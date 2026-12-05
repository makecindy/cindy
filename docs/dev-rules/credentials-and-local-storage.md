# 凭证与本地存储安全

> **状态**：权威开发规则（authoritative）
> **读取时机**：修改凭证或授权信息处理、文件落盘位置、用户持久数据、临时文件、
> 测试目录或运行时生成物之前
> **适用路径**：`apps/desktop/src/main/secrets/**`、
> `apps/desktop/src/main/**/*{C,c}redential*.ts`、
> `apps/desktop/src/main/{devKeychain,safeStorage}*.ts`、
> `apps/desktop/src/main/{userDataPath,regionUserData,legacyUserDataMigration}.ts`、
> `apps/desktop/src/test/vitest/{user-data-dir-setup,testDirectoryTemplate}.ts`、
> `apps/mobile/src/auth/secureStorage.ts`、`apps/mobile/src/**/*{C,c}redential*.ts`、
> `packages/**/*{C,c}redential*.ts`、
> `apps/desktop/src/main/authManager.ts`、`apps/desktop/src/main/localProfile*Migration*.ts`、`apps/desktop/src/main/maker-host/codex-auth-*.ts`

本文约束 Desktop、Mobile、共享 package、脚本和测试中的本地文件写入。数据库 migration
另见 [`database-and-migrations.md`](database-and-migrations.md)，Renderer 与 IPC 边界另见
[`electron-security-and-process-boundaries.md`](electron-security-and-process-boundaries.md)。

> **增量适用原则**：本规则约束新增和正在修改的代码，不要求为统一目录结构专项迁移
> 存量数据。存量凭证或用户数据迁移必须单独设计兼容、回滚和验证方案。

## 凭证不入仓

### 本地模式首次云登录：数据库、供应商密钥与资产边界

2026-11-17 回退 #10357 新增的资产交接：它将密钥与插件复制放入登录提交路径，
复制或 Windows 实例检查失败会阻断已提交登录的后续完成及原生供应商绑定。
登录继续沿用原数据库与原生供应商绑定流程。自定义请求头、插件及偏好仍留在本地模式。
#12399 单独接续本地自定义供应商的 Pi、Codex、Claude Code API key。仅当显式登录获得本机
首次认领、且本地数据库快照成功发布至该账号时生效。发布前按快照中的供应商定义和启用的
runtime 冻结密文；暂存写入失败时仅凭原密文摘要继续。安全存储目录中的临时密文和摘要
绑定到该账号的随机批次，数据库发布回执核对实际目标文件身份。重试只使用原批次，并复核
供应商定义。目标已有值、来源无法证明或供应商定义已变化时保留双方数据。登出、普通切号
和缺少逐项证明的旧认领不会接续新密钥。重试由主实例的 `beforeEnsureReady` 触发：它先核对当前
云账号，再在原有数据库认领锁和独占访问检查下尝试完成剩余项。密钥处理失败不阻断登录。
密文通过同卷硬链接排他发布；文件系统不支持时保留本地源与已冻结批次。

回退只撤销代码，不清理源资料、已复制的目标资料、`.local-profile-assets-v1.json`
或 `.local-profile-assets-*` 暂存目录，也不撤销原账号认领或修改历史数据库 migration。
尚未完成的资产计划不再自动续跑；未来恢复交接时必须兼容这些记录，并保留用户后续修改。
再次接入前须覆盖迁移失败后登录仍可完成、插件初始化不抢占待交接目标，以及重启后的恢复。
登录回归入口为 `authPostCommitStartup.test.ts`。

### 通用存储要求

- 用户凭证、OAuth 授权、API key、访问令牌、刷新令牌、私钥和 Agent 授权文件不得以
  复制、链接、fixture、日志或生成物等形式进入仓库工作区或任何可能被 Git 跟踪的路径。
- `.gitignore` 只是误操作兜底，不是凭证存储方案。发现凭证曾进入 Git 历史时，应立即
  停止传播并通知用户作废凭证；删除工作区文件不能撤销泄露。
- 运行时需要持久化秘密时，复用现有 Main／宿主管理的 credential store 或 Electron
  `safeStorage` 边界。不要新增自定义明文凭证文件，也不要把秘密下放给 Renderer、插件
  或不受信任页面。
- 可信 Node Worker 的显式例外：`node.secretBindings[].oauthSecret` 只能引用本插件
  已声明的 OAuth key；这是调用时的凭证解析边界，不是发布或安装的能力支持门禁。
  引用尚不可用时保留声明，在调用时返回不支持／配置错误，不读取其他插件凭证。
  Host 根据本次 `authAccount` 刷新并注入
  短期 access token；不得注入 refresh token、返回 Renderer/Agent、写日志或落盘。
  Worker 启动第三方 CLI 时仅用该次子进程环境传递，不修改全局环境或复用他账号配置。
  这是高权限 Node 的受审查信任边界，不是系统沙箱或对恶意 Worker 的隔离保证。
  实现与回归见 [nodeRuntimeBroker.ts](../../apps/desktop/src/main/cindy-brain/nodeRuntimeBroker.ts)
  和 [nodeRuntimeBroker.test.ts](../../apps/desktop/src/main/cindy-brain/__tests__/nodeRuntimeBroker.test.ts)。
- 插件自定义的账号昵称、展示偏好和业务配置属于插件数据，使用现有隔离 `/kv`，
  不扩充 Host OAuth 账号模型、凭证库或专用接口。插件按账号 ID 合并这些数据用于展示
  和选择账号；传给 Host 的授权身份仍是账号 ID，不能用昵称替代。
- 远程声明式 API Key/PAT 可通过 [签名输入桥](../remote-plugin-oauth.md) 的密码卡一次性
  提交；专用本机 IPC 验证设备、插件、卡片、完整字段展示后加密交给目标 Host 原 executor。
  只写已声明的单个 user Secret，不读回、不批量同步、不开放账号 vault。值只短暂存在于
  输入组件/Main 调用中，不进入 Renderer store、Agent、普通远控、日志或历史。CLI PKCE
  的私有回调也只交给发起的可信 Node RPC，不能返回沙箱 main.js 或业务 stdout。
- 新电脑设置的「密钥」一步（[产品规则](../product-rules/new-device-setup-migration.md)）是
  上一条「不批量同步」之外唯一的例外：只在新电脑勾选、原电脑的人在本机弹窗允许后，一次性复制
  所选连接与插件里由用户填写的 API Key / PAT。原电脑按自己的数据列名、只读不改；值以本次请求的临时
  X25519 公钥加密，新电脑只在 Main 内存中解开并写入各自原有的存储，不经 Renderer，也不覆盖新电脑上
  已有的值。OAuth 账号与刷新令牌、登录派生与主机托管凭证、IM 凭证和 SSH 私钥不在此列。实现见
  [transfer.ts](../../apps/desktop/src/main/setup-migration/transfer.ts)。
- 代输入（[产品规则](../product-rules/input-handoff.md)）复用同一签名输入桥：每一步按
  (requestId, revision) 绑定，主人填写的**所有**值（不只密码）只在 Main 执行输入那一下存在，
  提交对象用后逐键删除；不进 Renderer store、续接消息、任务记录、数据库、日志、IM 或推送。
  卡片快照只含界面结构与界面上显示的文字；截图像素只走本地受信 IPC 或加密 offer。
  宿主注入任务 shell 的 askpass（`SUDO_ASKPASS` / `SSH_ASKPASS` / `GIT_ASKPASS`，经
  `taskShellEnv`）只携带本机一次性路由，不携带秘密；口令只写回发起的那个进程。
  设备码「复制代码」写入的是界面上本就显示的短期代码，不属于主人填写的值。
- access token 等只需短期使用的秘密优先保留在内存中。日志、错误、遥测和调试输出不得
  包含凭证明文、完整鉴权头或可直接复用的授权材料。
- 测试只使用明显无效的假凭证，不读取或复制开发者真实的 `HOME`、Agent home、
  Electron userData 或系统凭证目录。

### 自定义 MCP 请求头

`custom_mcp_servers.headers` 的非空请求头整体使用系统 `safeStorage` 加密，保存为
`safe-storage:v1:<base64 密文>`；空映射仍为 `{}`。密文和其余配置在同一条数据库写入中
原子提交，加密不可用（含 Linux `basic_text` / 未知后端）时拒绝写入，不降级明文。
读取旧版 JSON 行时先加密、再以原行内容和 `updatedAt` 作条件更新；失败保留原行并报错，
不覆盖并发修改、不改变运行期代次。密文读不出时不返回空值，错误不含明文。
此转换不会擦除既有备份、历史 WAL 或 SQLite 旧页。回退不支持此格式的旧客户端会读不到
请求头；应前滚修复，不把密文转回明文来恢复兼容。实现与回归：`maker-host/custom-mcp-store.ts`
及同名测试。Bearer token 继续走现有独立安全存储。

## Codex 共享凭证与 Windows 独立登录

Codex 共享登录使用文件软链接，不创建硬链接。Windows 无文件软链接权限时，
显式连接进入现有的 Cindy 独立 OAuth 登录流程，凭证由 Codex 写在该实例的
`codex-home/auth.json`；后台对账不复制 token，不按时间戳双向同步。
独立 OAuth 回退仍受普通 Dev 禁止发起登录的写入门禁约束。启动 OAuth 前须确认
本实例 auth 路径缺失或为单链接普通文件；旧别名清理失败、仍有共享链接或无法
确认文件类型时拒绝启动，不把系统凭证交给声称独立的登录流程。

升级只迁移当前实例的旧硬链接：可创建软链接则替换本实例的别名；不可创建时，
仅移除仍与系统文件同 inode 的本实例硬链接，系统文件的字节和 inode 保持不变。
已有独立文件保留。其它 profile 的别名由对应 profile 升级时迁移，不通过重写
系统文件一次性拆链。早期开发实现遗留的 `.swapbak` / `.copytmp` 保留原样，
不自动恢复或删除，避免撤销原生 Codex 登出或干扰仍在运行的旧实例。
既有只读 Dev 消费 Release 凭证的一次性快照例外保持不变。
目录 junction 或软链接可能让两个不同路径实际指向同一 `auth.json` 目录项。
判断时展开父目录别名，不能仅比较路径字符串，也不能将不同名字的硬链接视为
同一目录项；同一目录项直接复用，不执行迁移、快照覆盖或失效时的文件删除。

Windows 的共享链接替换需要先删除本实例的目标。对同一目标目录项的 `relink`
在进程内串行至恢复和临时文件清理结束，目录别名共用队列，不同 home 互不等待。
队列完成后释放；POSIX 仍直接原子覆盖。这不提供跨进程锁，也不阻止原生 Codex
刷新凭证；目标已被外部重建时仍按现有恢复规则保留，不能覆盖其新一代字节。

实现与回归见 `maker-host/codex-auth-link.ts`、`auth-adapters.ts`、
`codexAuthLink.test.ts` 和 `codexAuthInvalidation.test.ts`。

Windows 的无覆盖发布子进程首次超时为 15 秒，通过下述核对后唯一一次重试为 60 秒，
两个子进程预算合计最多 75 秒（不含文件状态读取）。CI run 46378930357 曾耗尽两次
相同的 15 秒预算；延长重试只提供有界的启动余量，不保证修复所有 Windows 启动阻塞。
子进程结束后若源目录项已消失、
目标仍是开始时记录的目录项，则接受已提交结果；否则仅在确认超时、源目录项的
身份／大小／修改时间未变且目标确实不存在时重试一次。读取状态失败不等于不存在，
目标存在或来源变化时不重试；第二次超时返回脱敏的 `ETIMEDOUT`，不泄漏子进程命令、
路径或环境。重试仍用原子无覆盖的 `File.Move`，不使用硬链接或覆盖重命名。
实现与回归见 `maker-host/codex-auth-file-move.ts`、`codexAuthFileMove.test.ts` 和
`scripts/check-windows-codex-auth-move.mjs`。

## Claude 订阅只经 Claude Code 自己的登录

Anthropic 只允许用户用自己的订阅登录**未修改的 Claude Code**；第三方应用不得提供
Claude.ai 登录，也不得收集、存储或中转订阅凭证。Cindy 因此只做内置 CLI 的外壳：

- 登录只拉起内置 CLI 的 `claude auth login --claudeai`，登录态只读
  `claude auth status --json`。JSON 缺少套餐显示名时，可在同一 binary、env、账号目录和剩余超时
  预算内读取一次 `auth status --text`，仅在邮箱与组织匹配时补充 `planDisplayName`；文本不作为
  登录或权限依据，失败仍保留 JSON 登录态，不读取原始 profile／凭证文件。
  凭证留在 CLI 默认凭证库（macOS 钥匙串 / `~/.claude`），
  Cindy 不读取、不复制、不刷新它。默认账号的会话与登录检查不设 `CLAUDE_CONFIG_DIR`
  （dev 多实例的默认账号也一样），确保仍能看到终端已有登录。
  2026-11-07 起，用户显式添加的[供应商内订阅账号](../product-rules/subscription-account-pools.md)
  使用官方多账号方式：只在该账号的 CLI 子进程设置 `CLAUDE_CONFIG_DIR=~/.claude-cindy-<owner摘要>-<随机id>`，
  登录、状态、用量、任务及分叉始终使用同一目录。生成的目录不含邮箱。用户在「添加账号」里连接已有登录时，可复用执行电脑经官方 CLI 核实的既有目录。连接请求只接受执行电脑为当前 owner 签发的短期选择回执，提交时重新核实登录。自定义目录及身份随 owner 的账号池保存，移除后保留目录与 CLI 登录。
  2026-11-13 裁决的 Claude 单独供应商同样如此（账号放在哪个供应商记在 `subscription-account-placement.json`，不含凭证）：账号并入、移动或拿出只改它属于哪个供应商，目录与官方登录不动；
  不复用 09-24 已停用的旧 Claude 连接及其 Cindy 自存凭证。
  Cindy 从不设置 `CLAUDE_SECURESTORAGE_CONFIG_DIR`，并在启动与每次调起 CLI 时剥掉继承值：
  CLI 用它（优先于 `CLAUDE_CONFIG_DIR`）决定读哪条钥匙串登录，空值会退回默认登录。
  SSH 远端的配置目录仍由远端 cc-manager 自己管理，不在此列。
  只有 Claude.ai 订阅账号的 OAuth 登录算「Claude 订阅」；CLI 用 Console 账号、API Key、
  apiKeyHelper、中转 token 或第三方云登录时按 `not_a_subscription` 处理，也不替用户改 CLI 的登录。
- 登录态读取不得阻塞与订阅无关的路径：启动只在已连接时等待，列表类读取用缓存并后台刷新，
  读失败有退避。
- 订阅会话由 SDK 拉起同一个 CLI，自己读凭证、直连 Anthropic：不设 `ANTHROPIC_BASE_URL`、
  不设 `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST`、不注入任何 token；认证 env 中的凭证键在
  合并后一律剥除（maker-core env-builder `nativeCliAuth`）。Host 只可补代理 env：代理 env
  给的 HTTP 代理原样继承；系统代理或 SOCKS5 时 `HTTPS_PROXY` 指向本机只接受 CONNECT 的回环
  端口，它对每个目标重新按系统代理 / PAC 决定直连或走代理（env 作用于整棵进程树，含 Bash
  工具里的 git / npm，内网例外必须照旧直连），明文 HTTP 不下发代理。都是 TCP 隧道，TLS
  端到端，代理、转发端口与 Cindy 都看不到凭证。
- 订阅会话不设 host 接管标记，并保留 `claude-desktop` 入口，
  CLI 会启用 Desktop 宿主的项目级上游 / 鉴权环境过滤。OAuth token 路径同样保留该入口
  的刷新回调白名单；API Key 路径使用 SDK 原生 `sdk-ts`，避免 Individual API 额度被
  Desktop 身份误拒（[上游报告](https://github.com/anthropics/claude-code/issues/106458)）。
  API 路径仍通过 `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1` 锁定上游和认证，远端在
  route materialization 后按最终认证形态重选入口。入口身份不改变凭证来源，普通项目
  设置、权限与 hooks 仍由 CLI 加载。SDK 模式仍没有终端的工作区信任确认，因此继续对
  CLI 实际加载的项目级设置（工作目录的两份文件，加上主仓库根目录的 `settings.local.json`）
  设闸作为纵深防御（maker-core `workspace-settings-guard`），不依赖上游过滤替代宿主检查：
  - 每次拉起 CLI 进程前（含会话中途重建）命中就拒绝启动；
  - 会话运行中，任何设置变更（ConfigChange hook）与 Cindy 触发的 flag settings 应用（切模型 /
    effort / fast）前都整体复查；命中即判会话已污染，阻止这次变更并结束当前 CLI 进程——被拒
    的文件还在磁盘上，CLI 之后任何一次全量重读都会读到它，不能只拦一次；
  - 订阅会话禁用 EnterWorktree（它会把项目根挪到未检查、也不被 watcher 监视的目录）；
  - 解析不了的文件按命中处理（读不懂不等于 CLI 不应用）。
    命中范围是改写上游、鉴权或 TLS 信任的键，代理、模型、权限与 hooks 不拦。
- 未指定来源的会话：有网关 key 走网关；没有时只有 Anthropic 一方模型交给本机登录，其它模型
  仍经 loopback proxy 按模型路由。loopback proxy 从不转发订阅流量：显式订阅会话或无 Cindy
  凭证的 claude-* 请求到了 proxy 一律本地拒绝。
- 订阅只对本机 `claude-code` 开放：Codex / Pi 不列订阅模型，Codex 显式选中时本地拒绝；
  SSH 远端、辅助 one-shot（标题、自动复核等）不使用订阅。订阅会话的子代理请求同样由 CLI
  直连，只注入 Anthropic 一方的子代理模型覆写。
- 「断开」只撤销 Cindy 的使用许可（`nativeProviderAuthBinding`），不登出 CLI。
  旧版独立 Claude 账号已停用，但不删除其已存凭证。
- 套餐余量由内置 CLI 的 `get_usage` 控制请求查询（CLI 用自己的登录发请求，拉起时不读
  项目级设置、不起 MCP、不落会话记录），会话内的 SDK `rate_limit_event` 做增量刷新；
  模型列表来自 SDK `supportedModels` 与 Registry；
  不得为此恢复用订阅 token 直接调用 Anthropic API。
- **长期令牌是这一节唯一的例外**（2026-11-24 用户裁决，产品行为见
  [账号池规则](../product-rules/subscription-account-pools.md)「Claude 长期令牌」）。普通登录由服务端限定约
  四周的寿命，刷新不延长，无人值守的任务到期即断；官方给这种场景的办法是 `claude setup-token`（约一年
  有效、只有模型请求权限）。这条命令只把令牌显示在终端里、不保存，所以由 Cindy 代办：
  - 在伪终端里运行内置 CLI 的 `claude setup-token`，浏览器授权仍由 CLI 打开、在 Anthropic 的页面完成；
    Cindy 不自己发起 OAuth，也不向用户索要令牌。授权后从还原出的终端屏幕读出令牌，写进**该账号自己的
    Claude 配置目录**，随即重读登录态确认 CLI 认了它，不认就删掉。令牌只在这一次调用里经手：不进
    Cindy 的数据库、设置、日志，不发给 Renderer、Agent、插件或其他电脑，也不随新电脑设置迁移。
  - macOS / Linux：目录下的 `cindy-long-lived-token`（仅本人可读）。每次拉起 CLI 时把这个文件的句柄交给它
    （`CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`），由 CLI 自己读；Cindy 只判断文件是否存在，不读内容，
    也不把令牌放进任何进程的环境变量。不依赖用户级设置，设备托管与隔离伙伴会话同样拿得到；终端里的
    `claude` 不受影响。这个变量官方文档未记载（Anthropic 自己的远程环境在用），所以
    [smoke-claude-sdk.mjs](../../scripts/smoke-claude-sdk.mjs) 对内置 CLI 实测这条途径；升级 CLI 时它不过就不能升。
  - Windows：CLI 经 `/dev/fd` 读句柄，Windows 上不通（2026-11-24 实测）。令牌写进该账号用户设置文件的
    `env.CLAUDE_CODE_OAUTH_TOKEN`，由 CLI 加载用户设置时自己读；只合并这一个键，读不懂的设置文件原样
    不动。不加载用户设置的会话读不到它，账号池因此不把这类账号派给它们（见产品规则）。CLI 默认目录
    与终端共用，Windows 上不给默认账号写令牌。
  - 这是一份明文凭证文件，与「不要新增自定义明文凭证文件」相悖：它放在官方 CLI 自己的配置目录里、
    只供官方 CLI 读取，是官方「把令牌设为环境变量」做法的等价物，不是 Cindy 的凭证库。除此之外不得
    仿照它新增别的明文凭证。
  - 账号是谁仍只认普通登录：长期令牌没有读资料的权限（服务端 403），状态命令因此不带邮箱与套餐。
    令牌在位时再读一次不交句柄（Windows 为跳过用户设置）的状态，取那份普通登录的邮箱、套餐、到期日
    与完整余量；普通登录结束后沿用已记下的身份。JSON 状态分不清长期令牌与中转 token，必须以文本状态
    里写明的来源为准，中转 token 照旧按 `not_a_subscription` 处理。
  - 「停用」只删本机这份令牌；官方没有作废命令，它在 Anthropic 那边仍有效到期满。
  - 实现见 [claude-setup-token.ts](../../apps/desktop/src/main/maker-host/claude-setup-token.ts)、
    [claude-long-lived-token.ts](../../apps/desktop/src/main/maker-host/claude-long-lived-token.ts)、
    [cli-login-status.ts](../../packages/maker-core/src/agents/claude-code/cli-login-status.ts) 与
    [local-process-spawn.ts](../../packages/maker-core/src/agents/claude-code/local-process-spawn.ts)；回归见
    [claudeSetupToken.test.ts](../../apps/desktop/src/main/maker-host/__tests__/claudeSetupToken.test.ts)。
- 实现见 [claude-native-cli.ts](../../apps/desktop/src/main/maker-host/claude-native-cli.ts)、
  [env-builder.ts](../../packages/maker-core/src/agents/claude-code/env-builder.ts)；回归见
  [claudeAuthAdapterOAuthEnv.test.ts](../../apps/desktop/src/main/maker-host/__tests__/claudeAuthAdapterOAuthEnv.test.ts)
  与 [env-builder.test.ts](../../packages/maker-core/src/agents/claude-code/__tests__/env-builder.test.ts)；
  真实 CLI 的入口、项目设置、原生 / SDK hooks 与权限回归见
  [smoke-claude-sdk.mjs](../../scripts/smoke-claude-sdk.mjs)。

## Linux 凭证后端

- Desktop 在 Electron `ready` 之前为 Hyprland、labwc，以及没有桌面身份的会话默认选择
  `gnome-libsecret`。Chromium 不认识这些会话时会落到 `basic_text`，打包版会把它当成
  加密不可用，即使 Secret Service 已经解锁。桌面身份依次取非空的
  `XDG_CURRENT_DESKTOP`、`XDG_SESSION_DESKTOP`、`DESKTOP_SESSION`。GNOME、KDE、XFCE
  等 Chromium 已能识别的桌面，以及 sway、niri 等未证实的命名桌面，保持 Electron 原有选择。
  实现见 [linuxPasswordStore.ts](../../apps/desktop/src/main/linuxPasswordStore.ts)，回归见
  [linuxPasswordStore.test.ts](../../apps/desktop/src/main/__tests__/linuxPasswordStore.test.ts)。
- 显式 `--password-store` 优先于此默认值。系统仍需提供可用且已解锁的 Secret Service
  （例如 GNOME Keyring）；此修复不安装或解锁钥匙串，也不新增明文降级。libsecret 缺失时
  Chromium 仍会回退，Cindy 继续拒绝明文。现有仅限开发版的
  `XDT_DEV_SAFE_STORAGE_BASIC=1` 调试行为保持不变。
- 不把空的桌面环境变量本身当成禁止登录的条件，也不在启动时探测钥匙串。用户发起验证码
  请求、验证码提交或浏览器登录时，才检查当前加密后端是否可用；不可用则返回既有的
  `CREDENTIAL_STORE_UNAVAILABLE`，不发送验证码、不打开浏览器、不交换授权码。凭证读取
  失败时记录后端名称、`password-store` 开关类别，以及是否有桌面身份、是否有会话总线
  两个布尔值，不记录桌面名、总线地址、令牌或完整环境变量。加密不可用且 vault 或退出
  标记文件确实不存在时，日志说明记录缺席且后端不可用，仍抛出
  `CREDENTIAL_STORE_UNAVAILABLE`，不把已有但暂时读不出的记录当成已删除。
- 旧版临时处理：完全退出 Cindy 后运行 `cindy --password-store=gnome-libsecret`。
  实机验收需覆盖登录、退出应用后正常启动仍保持登录，以及 `cindy://` 回调启动路径。

## macOS safeStorage 钥匙串条目

- macOS 上 Electron `safeStorage` 的钥匙串条目名由 `app.name` 派生
  （service = `<app.name> Safe Storage`）。当前语义（#871）：packaged cn / global 与
  **共享 userData** 的 dev 共用 `Cindy Safe Storage`；**显式隔离**的 dev 沙箱
  （`--isolated` / `XDT_ISOLATED=1`）在首启（profile 为空）时选定独立的
  `CindyDev Safe Storage`，并把身份写入 profile 根的 `keychain-identity` 标记文件、
  跨重启粘住（见 `apps/desktop/src/main/devKeychainName.ts`；身份不能用「目录是否
  为空」做持续判据）。隔离沙箱默认目录随之升纪元为 `<userData>-dev2[-<名字>]`：旧
  `-dev` 目录属 `Cindy` 身份纪元、留给旧 checkout，同名目录被两种身份轮流打开会互毁
  密文。无标记且已有数据的旧沙箱永久保持默认条目名（存量密文绑定旧
  条目主密钥，零迁移只对新沙箱成立）；裸设 `XDT_USER_DATA_DIR` 只是目录覆写、不表达
  隔离意图（devCliFlags 契约），**绝不认领 `CindyDev`**——但打开的目录已带标记时依
  标记运行（观察模式：身份是 profile 的属性，不随启动旗标切换），标记不可读或内容
  不可识别同样拒绝启动。空 profile 的身份在两种模式下都经标记文件**原子落定**
  （隔离启动认领 `CindyDev`，覆写启动认领默认身份 `Cindy`，输家依胜者标记），
  防并发启动对同一 profile 以两种身份写密文。
- 钥匙串条目名与 userData profile 的存量密文一一绑定：**不得**在共享既有 profile 的
  进程里改 `app.name`——换名后新写入的密文对共用该 profile 的其它身份不可解，双向串坏。
  改动条目名属存量凭证迁移，按上方增量适用原则必须单独设计兼容/回滚/验证方案。
- Cindy Make 的托管个人版按已验证的本机启动交接继承原版的 profile、设备身份与钥匙串
  名称；Dev 和安装版同属原版。它只能沿用现有身份，不能认领另一套钥匙串或复制凭证。
  已有 `keychain-identity` 必须与交接身份一致；无标记只接受默认身份。原版入口和普通
  packaged 启动的原规则不变，不开放任意环境变量的 packaged profile 覆写。
  见 [versionStartup](../../apps/desktop/src/main/cindy-make/versionStartup.ts)。
- 同机装过 cn 与 global 双版的机器上，后启动的版本首次访问 `safeStorage` 会触发系统
  钥匙串授权弹窗，属 macOS 按预期征求同意；应引导用户点「始终允许」。点「拒绝」后
  加解密降级失败，authManager 的 safeStorage helpers 会按原因落一次 warn 日志。
- 不要在启动路径主动调用 `safeStorage.isEncryptionAvailable()` 做探测——macOS 上探测
  本身可能触发钥匙串授权弹窗，把弹窗时机提前到与用户动作无关的启动期。

### 登录凭证存储异常的恢复

- `CREDENTIAL_STORE_UNAVAILABLE` 不能作为验证码错误继续展示原表单；登录页进入恢复说明，
  保留凭证与私有票据，允许用户查看解决方法或重新尝试登录。
- macOS 正式版复用 `authCredentialRecovery.ts` 的单次进程恢复：启动和登录动作结束后均可
  请求检查，但只针对真实凭证操作已观察到的加密后端不可用；仍须未登录、屏幕解锁、无工作
  在运行且不是共享数据的被动实例。单个密文损坏或文件访问错误不得因此触发自动重启。
- 后端故障资格只消费 main 现有的 `credentialEncryptionUnavailable` 观察值，不依赖登录页
  当前步骤。返回或重置表单不清除已观察故障；后续真实凭证操作观察到后端可用时清除。
  不在启动路径探测钥匙串；仅在用户主动发起登录动作（取码 / 验码 / 浏览器登录）或显式登录
  提交遇到旧账号库解密失败时，执行内存级 `encryptString → decryptString` 往返自检：
  - 自检失败说明当前进程内加密后端（如 macOS 钥匙串拒绝/锁定）不可用：立即在发码/开浏览器前
    返回 `CREDENTIAL_STORE_UNAVAILABLE`，不消耗验证码限流配额、不修改已有密文文件，并写入
    `credentialEncryptionUnavailable` 供既有单次进程恢复消费。
  - 用户主动登录遇到主账号库解密失败时，先尝试读取原子写入留下的备份，保留其中可恢复的账号。
    新主库写入成功前必须始终保留可读副本，以应对磁盘写满、文件锁和进程中断。托管实例自动续期不获授替换权限。
  - 仅当主账号库与备份均无可恢复记录、读取无 I/O 错误、`decryptString` 失败且内存自检通过（证明当前密钥健康、
    旧密文永久不可解）时，显式登录事务允许在跨进程锁内以新凭证覆盖旧账号库，并在提交完成前
    保留旧密文快照以支持失败回滚；冷启动、后端不可用与文件 I/O 错误均保持 fail-closed。
  诊断日志仅额外记录脱敏枚举 `stage`（`io` / `backend` / `decrypt` / `decrypt-mismatch`）与
  `probeOk` 布尔，不记录路径、明文或密文。实现与回归见
  [authSafeStorageHealth.ts](../../apps/desktop/src/main/authSafeStorageHealth.ts)、
  [authSafeStorageHealth.test.ts](../../apps/desktop/src/main/__tests__/authSafeStorageHealth.test.ts)
  与 [authCredentialLoginRecovery.test.ts](../../apps/desktop/src/main/__tests__/authCredentialLoginRecovery.test.ts)。
- 登录页与已登录警示条共用 `CredentialStoreHelpDialog`。提示说明本机存储问题、按系统给出
  解锁与完整退出步骤，持续异常时提供错误码、日志目录和私下支持渠道；不承诺重启一定恢复，
  不建议删除钥匙串、清空凭证或反复获取验证码。打开日志目录不等于上传日志。

### 登录限流指引

- HTTP 429 与本机凭证存储异常分别显示；限流不请求凭证恢复或自动重启。
- 限流发生在已有登录步骤时，提示页的返回操作仅清除提示，保留原步骤、票据及输入，
  不派发 reset 或重新取码；初始化失败、没有可返回步骤时才重新初始化登录。
- auth-client 将有效 `Retry-After`（秒数或 HTTP 日期）转成可选 `retryAt`，经登录 IPC
  返回并显示本机时间；HTTP 日期有有效 `Date` 头时按服务器时间差换算。缺失或非法时
  明确提示未提供等待时间，不猜冷却周期。不自动重试、不新增限流持久状态。
- 主进程现有登录错误步骤保存可选 retryAt，renderer 重载后重放该步骤时仍返回原时间，
  不重新请求或重新起算。它仅存于当前进程内存，重置流程和退出进程不保留。
- AuthContext 镜像当前步骤及其等待时间，普通初始化、添加账号及登录操作共用同一投影；
  useLogin 不另存一份。进入新步骤、其他错误及取消不能沿用上次的等待时间；读取已有
  错误步骤的成功 IPC 回包不等于登录成功，不清除该步骤的等待时间。
- 限流帮助不建议重启、重装或切换网络，持续异常时引导用户将日志、版本和出错时间私下
  提供给支持人员。复用本机日志目录入口，不自动上传。旧响应适配器可省略 headers，
  旧 IPC 消费者可忽略 retryAt；Mobile 暂不增加等待时间界面。

### 运行时会话续期退避

Desktop 冷启动恢复已保存的登录时，DNS／断网、服务端临时错误及区域端点清单暂不可用
不会清除凭证，也不在有限次数失败后放弃。启动画面仍只等待原有的 20 秒，恢复流程在
后台持续按下述随机退避策略重试；直到恢复成功、凭证明确
失效，或用户开始新的登录／退出／切换账号／进入未登录模式。人工操作使旧流程失效，
迟到响应不能覆盖新界面身份；不通过中断正在轮换凭证的网络请求来实现取消。
已发出的刷新若成功，先在既有凭证事务中核对仍保存着请求所消费的凭证，再保存轮换结果；
即使用户正在手动登录，也不能丢掉这一结果。旧账号仍保存时仅更新它的凭证，不重新激活，
不覆盖较新的凭证，也不复活已退出的账号。
登录页「重试」优先恢复已保存的登录，复用正在进行的请求，并可提前结束普通网络失败
的等待，但不能绕过服务端冷却时间。运行时续期也不与冷启动流程并发轮换同一凭证。
实现与回归见 `authManager.ts`、`authColdStartRecovery.test.ts`。

Desktop 冷启动恢复与运行时 refresh 共用随机指数退避策略：连续失败后的等待区间依次为
1–2 分钟、2–4 分钟、4–8 分钟，之后持续在 5–10 分钟内重新随机取值，不设次数上限。
429／503 的有效 `Retry-After` 更长时先遵守服务器期限，再追加当前退避档位的随机间隔，
防止所有客户端在同一个服务器恢复时间一起重试。等待期间的主动调用不发请求、不延长
原期限，也不清除凭证。成功续期／登录清除等待，登录代次改变后旧等待不约束新账号；
冷启动画面超时转后台不能重置失败次数。冷启动的等待期限和失败次数归属于当前保存的
凭证，返回／取消再恢复沿用原期限，取消后的迟到限流响应也必须保留期限；手动重试释放
纯网络错误的等待时不清零失败次数。恢复停止期间的启动超时不能清除手动登录进度。
网络变化、resume 或普通 relay 恢复信号均不能跳过等待或清零失败次数；在途请求仍复用
同一个 promise，恢复信号不能在旧请求结束后追加立即续期。只有用户主动点击登录页重试，
且此前失败没有服务端响应、没有服务端等待期限时，才能提前结束冷启动等待。

运行时的唯一自动例外是：当前等待源于纯网络失败（`status=0` 且无 `retryAt`），随后收到
官方 relay 鉴权失败（含跨账号连接，排除自建中转）或 `serverApiClient` 按既有
`isRefreshableUnauthorizedCode` 认可的 401，才能启用小基数快速重试。其它调用方不提供
这一证据；5xx／429／503 或带服务器等待期限的失败仍遵守原来的长等待，401 不能提前。
relay 客户端对同类 issue 去重，只在连接刚转为 auth-failed 时通知一次；断网也不会清除
该 issue。因此 relay 只在这次通知时提供证据，节流窗后的延迟自救只复查 issue 仍在，不再
提供证据；持续的新证据来自 `serverApiClient` 的 401。
每次快速尝试都必须有上一次快速尝试发起之后收到的新可信 401 证据（可在上次请求在途时
收到）。发起尝试即消费已有证据；纯网络失败只推进快速档位并记录该档最早可再试时间，
不自动排下一次快速请求。没有新证据时，`authManager` 的计时器回到原来的长等待期限，
快速失败不增加长等待的失败次数或推后原期限；普通长等待到期后的失败仍按原策略推进。
快速档位在同一登录代次内跨断网及普通长等待重试保留，不因缺少证据回到第一档。

第一次在 `[0, 3s)` 内随机；快速失败后的 equal jitter 上界依次为 3、6、12、24、48、60 秒，
每次在上界的一半至上界之间取值作为最早可再试时间，封顶后仍随机。新证据到达时，快速
时间点取「该档最早可再试时间」与「收到证据的时刻 + `[0, 3s)` 随机」中较晚的一个，
避免服务器恢复后集中请求；最早可再试时间已过时也重新加这段随机，单次等待不超过 60 秒。
仅当这一时间点早于原长期限时才提前计时器；已经排上的快速时间点和在途请求继续合并，
重复 401 不重新取值、不推后。由 `authManager` 统一计时，不依赖调用方再次轮询。
有服务器回应或本地状态异常时退出快速通道并清零快速档位，沿用长等待及 `Retry-After`；
确定性失效走现有过期出口。成功续期／登录及登录代次变化使快速状态失效。
relay 原有 60 秒主动续期节流保持不变。
快速计时器续期成功也通知当前持有连接的实例，只立即重连仍有鉴权失败的官方连接，不打断
已在线连接或自建中转。
续期完成后的立即重连须复验 client、owner 与持有权，不能唤醒旧实例。
确定性失效和同机 token 替换恢复继续沿用原有判定。状态只留在进程内存中。
实现见 `main/authRefreshBackoff.ts`、`main/authManager.ts`；回归见
`main/__tests__/authRefreshBackoff.test.ts`、`main/__tests__/authColdStartRecovery.test.ts`。

## 路径与生命周期

闲置任务自动归档：当前账号本机的 `owners/<owner-key>/task-management.json` 保存显式偏好与
恢复任务的时间戳（仅任务 ID 和时间，不含消息／草稿）。复用原子 override 设置存储与 owner
代次隔离；读取损坏文件时不自动归档，不覆盖原文件。恢复默认保留恢复时间，过期记录在下次
写入时按最长 365 天保留期淘汰。设置不向其他电脑同步，普通归档内容处理不变。

| 数据性质                            | 正确位置                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 引擎二进制后台下载缓存 | `userData/agent-binary-downloads/<vendor>/<归档 SHA-256>/`，只有归档、续传碎片和绑定来源/平台/版本/哈希的就绪记录，不含凭证。每种引擎保留一个候选，切换候选时回收旧候选，超过 7 天的碎片在后续检查时重建。下载与消费共用跨进程缓存锁；启动前复验哈希，复制交给原安装器后回收缓存，解压后的中间包与旧版本仍由原安装器清理。回退旧客户端时这些缓存不会被识别成已安装引擎。见 `agent-binaries/download-cache.ts` |
| 主进程 V8 编译缓存 | `userData/main-compile-cache/<packaged｜source>/<版本>-<打包目录内 .js 文件名的摘要>/`，Node 在其下再按 Node／V8 版本分目录、按模块文件名存条目，只含编译产物，不含凭证或用户数据。各块按内容哈希命名，任一块重建都会换目录，旧条目不会在同一目录里累积。只在源码运行和代码位于当前用户目录下的 Windows 正式版开启（安全边界见 [Electron 安全与进程边界](electron-security-and-process-boundaries.md) §7）。主进程代码加载完后主动写盘一次（`process.exit()` 与崩溃不会触发 Node 的退出写盘），再删除本版本形态目录里其它构建的目录；本次未启用时清空本形态目录，因此每种形态最多保留一个构建，开发版实测约 20MB。源码运行和正式版可以共用同一 userData 同时运行，各自只清理自己的 `source`／`packaged` 目录，不删对方正在用的缓存；直接位于根目录下的旧布局目录由任一方删除。共用 userData 的 passive 开发实例不清理，交给主实例。启动环境已用 `NODE_COMPILE_CACHE` 开启缓存时，不知道缓存放在哪里，因此不清理任何目录；在允许开启的安装上照常写盘，在不允许的安装上不沿用。条目缺失、损坏或被 V8 拒绝时照常重新编译。`NODE_DISABLE_COMPILE_CACHE=1` 可关闭。见 `mainCompileCache.ts` |
| Codex 包内 shell 入口 | `<userData>/codex-package/<版本>/codex-path/codex`，打包版 macOS/Linux 在 `getMaker()` 选定实际运行的 Codex 后由主进程原子写入，转发到同包的 `bin/codex`；只更新带 Cindy 标记的旧脚本，不覆盖外来文件。随旧版本目录整体删除，不含凭证。实现见 `agent-binaries/codex-cli-launcher.ts` |
| Cindy 管理的持久数据                | Desktop 使用 `app.getPath('userData')`，共享 package 由宿主注入等价根目录                                                                                                                                                                                                                                                                                                                                       |
| 自定义插件市场来源标识密钥与取包记录 | `userData/owners/<账号>/plugin-market/source-id/v<N>/key`：32 字节随机密钥（十六进制），按代存放、用最高的一代；新的一代在同目录暂存子目录里以 0600 写好后整体 rename 成 `v<N>`，同一代只有一个写入者胜出（Windows 上与其它本机状态文件一样依赖用户 profile 目录的 ACL；读写都是异步的），只在本机，用来做 HMAC 生成不透明的 `sourceId`；不是用户凭证，不进日志、错误详情、备份、同步、日志上报或任何投影。缺失或内容损坏时发布下一代并读回胜出的那把（并发创建或修复的各方用同一把，跨进程同样成立）；在但读不到时不重建。重建只会让控制端把旧安装核实为「未确认」，不影响已装插件、批准状态或账本。`…/plugin-market/sources/<槽>/versions/<版本>/.git/cindy-fetch-identity.json`：该缓存版本实际取包地址去敏后的 `host/owner/repo`、`sourceId`、算出它的密钥标识 `keyId` 与 revision，随版本目录回收；不存原始解析地址或 `insteadOf` 注入的凭证。同一把密钥还用独立域名为远程管理操作的发起方（控制端设备身份）算不可逆标识，随操作号写进安装账本的可选字段 `remoteOperationBinding`（契约 V2.9），不存原始设备号；操作号与该标识不进日志。见 `plugin-market/sources/sourceId.ts`、`fetchIdentity.ts` 与[协议记录](protocol-compatibility/same-account-remote-plugin-management.md#自定义市场的来源身份) |
| 手动日志上传授权 | `<userData>/manual-log-upload-consent.json`。只保存用户在桌面「关于」明确同意的政策版本字符串，由主进程异步原子替换。记录随本机 profile 保留，删除文件或政策版本变化后需重新同意，损坏或不可读时禁用手动授权并保留文件。既有全局同意仍单独校验。崩溃设置恢复默认不清除此记录，不向其他设备同步。见 [日志上报授权](../client-log-upload-implementation-plan.md#44-隐私授权读取与持久化)。 |
| 浏览器用户配方与经验 | `userData/browser-recipes/<site>/recipes/<id 的 SHA-256>.json`，每站多个流程，原子替换；兼容旧 `recipe.json`，新文件优先。只保存参数化定义及 candidate/active/suspended 状态、浏览器 profile 范围，不保存试跑 inputs/页面返回值；禁止写入凭据，业务变动值用 inputs。同站 `experience.json` 最多保存 32 种操作形状（动作枚举、次数、时间），不保存 URL 路径/查询、选择器、脚本或输入输出；删除站点目录一并重置。重复形状仅提示当前 Agent 判断，不触发后台模型。试跑凭证与单轮修复预算只在 MCP 会话内存，暂停状态跨重启保留。 |
| 浏览器大结果补读 | MCP 工具会话内存中保留最近四份原始 JSON，每份最多 200 万字符；不落盘、不上传，关闭会话后释放。`readResult` 只能读当前会话生成的引用，沿用原页面实际 profile 的代输入读取限制；切换后端、stop 或读取受保护页面时清除。工具复用宿主现有生命周期与后端对象引用，在下一次访问及异步预检后核对，包括设置/其它任务切换、切走再切回和嵌入后端恢复；切换中的动作仍报告真实结果，但不缓存原文或保存试跑凭证。超过上限明确截断，不能声称完整原文已保存。 |
| 自建中转服务（Desktop） | `owners/<owner-key>/device-link-relay/`：`config.json` 只存选择、本机中转设置与服务器部署记录（地址、中转 ID、主人公钥，不含秘密）；`secrets/<中转ID>.enc` 是本机在该中转上的设备凭证与 Ed25519 签名私钥（本机当主人时即主人密钥），经 safeStorage 加密，Linux 只有 basic_text 时拒绝保存；第 1 版的 `credential.enc` / `owner-credential.enc` 读到旧配置时删除；`host/` 是本机运行中转时的数据（`relay-state.json` 只存各设备凭证的 SHA-256 与档案，0600 原子写入；`media/` 为设备间中转的文件，创建 24 小时后清理）。全部按账号隔离，账号作用域未提交时不读写。见 `device-link/selfHostedRelayConfig.ts`、`packages/device-link-relay` 与 [方案](../self-hosted-relay-plan.md) |
| SSH 访问：被控端记录 | `owners/<owner-key>/ssh-access.json`（同目录 `ssh-access.json.lock` 是跨进程锁）：允许 SSH 到本机的设备公钥（设备 id → `ssh-ed25519` 公钥、指纹、登记时间）与手动公钥（公钥、指纹、标签、添加时间）。只有公钥，没有私钥或其它凭证。在跨进程锁内读改写，0600 临时文件后原子替换；读不了时不覆盖、也不改授权文件。按账号隔离，换账号时上一账号的记录原样保留。开关只存 `device-link-settings.json` 的可选 `sshAccessEnabled`（用户的明确选择，恢复默认即删除）。Desktop 与 Host 共用 `ssh-access/sshAccessRecord.ts` |
| SSH 访问：派生的授权文件 | 用户主目录的 `~/.ssh/`，不在 Cindy 数据目录：Cindy 云电脑为 `cindy-owner-authorized-keys`（Cindy 管理，首行固定为 `# Managed by Cindy SSH access; manual edits are overwritten.`；镜像开机时暂扣的 `.held` 副本由 Cindy 重写后删除，只删以该行开头的）；其它 macOS / Linux 为 `authorized_keys` 顶部按 profile 区分的标记段，用户自己的行逐字节保留。都由上面的记录派生，冲突检查的原子写、0600，`~/.ssh` 缺失时以 0700 创建；符号链接或非普通文件不改写；关闭、主开关关闭或登出时清空本 profile 的段。没有标记行的云电脑文件视为手工维护，接管前先把其中的 ed25519 公钥导入记录。见 `ssh-access/authorizedKeysFile.ts` |
| SSH 访问：发起端专用密钥 | `owners/<owner-key>/ssh-access/id_ed25519` 和 `id_ed25519.pub`：每个账号在这台电脑上各有一对 Cindy 生成的 ed25519 密钥，目录 0700、明文私钥文件 0600、公钥文件 0644；发现目录或私钥权限过宽时，使用前收紧（Windows 除外）。私钥不出本机、不进入仓库或设备间迁移；只把公钥发给同账号的被控设备登记。私钥不加密是为了终端里的 `ssh cindy-<别名>` 不弹出解密提示。换账号或登出时保留原账号文件；从另一台电脑复制 profile 后若本机设备 id 不同，会重新生成密钥。见 `ssh-access/dedicatedKey.ts`、`sshAccessController.desktop.ts` |
| SSH 访问：发起端状态记录 | `owners/<owner-key>/ssh-device-access.json`（同目录 `ssh-device-access.json.lock` 是跨进程锁）：记录专用密钥对应的本机设备 id，以及各被控设备的别名、用户是否删除过主机、访问状态、最近的地址与端口、公钥指纹和公开的主机密钥；不含专用私钥。账号作用域未确定时不读写；跨进程锁内以 0600 临时文件原子替换，读取失败时保留原文件并停止该账号的自动登记。换账号或登出时记录留在原账号目录，旧账号的在途工作不能写入新账号目录。见 `ssh-access/sshDeviceAccessRecord.ts`、`sshAccessController.desktop.ts` |
| SSH 访问：发起端主机配置 | 用户主目录的 `~/.ssh/cindy.conf` 是 Cindy 管理的 SSH Host 配置，`~/.ssh/config` 只插入指向它的 Include；每台被控设备的 Host 别名同时是「SSH 远程主机」列表的 hostId，配置含地址、端口、用户名、专用私钥路径，以及固定的 `HostKeyAlias cindy-device-<设备 id>`、`UserKnownHostsFile ~/.ssh/cindy_known_hosts` 和严格主机密钥检查，不含私钥正文。新文件以 0600 创建，已有文件保留原权限；比较原内容后原子替换，别名改名时原地更新 Host 块。用户删除主机后只移除该块，不因设备变化自动加回；登出或换账号不自动删除已有主机块。见 `remote-ssh/index.ts`、`packages/maker-remote-ssh/src/sshConfig.ts` |
| SSH 访问：发起端主机密钥 | 用户主目录的 `~/.ssh/cindy_known_hosts`（同目录 `cindy_known_hosts.lock` 是跨进程锁）由 Cindy 写入被控设备公开的 SSH 主机密钥，按固定 `cindy-device-<设备 id>` 而非可变 Host 别名归属；Cindy 不读写用户的 `~/.ssh/known_hosts`。多个 profile／账号共用此文件时只替换指定 HostKeyAlias 的行，其余字节保留；`~/.ssh` 缺失时以 0700 创建，跨进程锁与冲突比较后用 0600 临时文件原子替换。符号链接、非普通文件或过大文件拒绝改写；登出或换账号不清空已有行。见 `ssh-access/knownHostsFile.ts` |
| 设备身份替换记录 | profile 根 `device-identity.json`，Desktop 与使用同一 profile 的 Node Host 共读：`{ version: 1, deviceId, replaces, retiredDeviceIds?, createdAt }`，`deviceId` 为随机 64 位小写十六进制，`replaces` 为本机的硬件设备身份，`retiredDeviceIds` 记录已让出的替换身份，供 Agent-Net 识别旧证书。两种来源：一是用户在「另一台电脑在用本机设备身份」提示中确认后写入（原子替换，重启生效）；二是全新 Linux 云桌面在首次报到前（`/etc/cindy-cloud/enrollment.json` 有效且既无 `~/.local/state/cindy-cloud/<requestId>/{signed-in,linked,pkce}` 标记，也无 `safe-storage` 持久登录凭证或 PKCE 验证器文件，失败闭锁）以 `wx` + 硬链接仅在缺失时原子创建 0600 文件，避免宿主机固定 `machine-id` / `product_uuid` 在重装或回收复用后撞上已退役的云设备号，已登录过的云桌面原地升级保持原身份不变。启动时只有 `replaces` 等于本机当前硬件身份才采用，profile 被复制到硬件身份不同的电脑或硬件身份变化时自动回到硬件身份；记录缺失或损坏同样回到硬件身份，不会让没换过身份的电脑变化。显式 `XDT_DEVICE_ID_OVERRIDE` 始终优先。不含凭证，不按账号隔离，退出或切换账号不删除；删除文件即回到硬件身份。见 `deviceId.ts` 与 `device-link/deviceIdentityConflict.ts` |
| 自动化任务 Webhook | `owners/<账号>/schedule-webhooks/`：`state.json` 存本机端口、排队事件所属的本机路由 ID、固定元数据和 24 小时投递回执，不含请求正文和密钥；`secrets/<路由 ID>.enc` 存开发版本机入口的 safeStorage 加密签名密钥；`remote-identities.json` 只存任务 ID 与本机触发路由 ID 的对应关系，不含云端 URL 或密钥，创建请求前落盘、云端删除确认后清除，离线关闭时保留以防重启复用旧地址。宿主创建时固定账号目录，队列、身份与密钥的读写及清理始终使用该目录，停止后的迟到操作不得改用新账号目录。均为 0600 原子写入；触发条件关闭或任务删除时清理本机队列与密钥，启动时补清孤儿文件。加密不可用时生成密钥明确报错，不回退明文；启动不访问钥匙串，首个事件才解密。见 `scheduler-host/webhook/index.ts` 与 `__tests__/host.test.ts` |
| macOS 桌面小组件数据 | `~/Library/Application Support/<应用 bundle id>/Widgets/usage-widget-snapshot.json`，Desktop 主进程在桌面上放了 Cindy 小组件时写入，内容与手机组件读到的快照相同（订阅余量与每日用量，不含凭证），原子替换写入、权限 0600。桌面小组件扩展的沙盒只开放这一目录、只读（`native/desktop-widgets/build.mjs` 按 bundle id 生成路径与 entitlements）。退出登录后写成空状态，不再保留上一个账号的读数；App 卸载不会自动删除。见 `apps/desktop/src/main/quota-overview/desktopWidgets.ts` |
| Mobile 登录凭证 | `expo-secure-store` 的 `cindy.mobile.auth.session.v1`（当前登录的 refresh token 与区域）和 `cindy.mobile.auth.accounts.v1`（已存账号的凭证）。iOS 钥匙串档位为「开机后首次解锁起可读写」（`AFTER_FIRST_UNLOCK`）：用户在锁屏通知或 Apple Watch 上点了按钮，App 要在后台续期登录才能把结果送到电脑，见[通知上的按钮](../product-rules/notification-actions.md)。两项必须同档——续期同时读写二者，只改一项会在锁屏时提前失败。普通构建的已有条目在下一次写入时改档；其余钥匙串条目保持「解锁时可读」，锁屏后台冷启动由 `lockedLaunchGate.ts` 等待解锁。CarPlay 构建例外（2026-11-13 经用户确认）：仅设备 ID、官方 Agent Net 身份和自建中转连接秘密使用 `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`，登录两项仍用原档位。启动闸门先原地迁移这些精确槽位的访问属性，再检查实际可读性；旧条目迁移及每次重启后的首次使用仍需解锁，其他条目不放宽。迁移不复制值、不重建身份、不恢复已删除条目，详见 [CarPlay 首版](../research/carplay-voice-first-version.md)。锁屏时读不到这两项不算退出登录：续期报 `AUTH_STORAGE_LOCKED`，调用方按可重试失败处理，不清本机数据。冷启动仅在账号与区域均匹配时展示缓存资料；暂时无法确认身份则显示「正在恢复登录状态」，回前台、网络恢复和退避计时会重试。普通业务 401 最多续期重放一次，续期的网络错误、5xx 或无法识别的 401 均保留会话。认证服务明确拒绝现有凭证时要求重新登录。若读取成功但账号库已损坏，登录页提供恢复入口，只有成功完成显式登录后才修复该记录。见 `apps/mobile/src/auth/secureStorage.ts` |
| 模型组 | `owners/<账号>/model-groups.json` 只存用户建的路线与模式（名字、引用的供应商连接 ID 与模型、选法、例外），全部删除即删文件；`owners/<账号>/model-group-decisions.json` 存最近 50 次选择（组名、模型、来源、推理强度、原因、当时的配额与时间），不含消息、任务标题、账号或凭证，原子写入，损坏按空读取，登录前不读写。见 `main/model-groups/store.ts`、`decisionLog.ts`。 |
| 模型组任务记录 | `owners/<账号>/model-group-session-bindings.json` 按任务 id 记这个任务来自哪条路线或模式（组的 id）以及正在用的候选（引擎 + 供应商连接 ID + 模型），最多保留最新 2000 条；撞配额时据此提议换来源。不含消息、任务标题、账号或凭证，原子写入，损坏按空读取，登录前不读写。见 `main/model-groups/sessionBindings.ts`。 |
| 个人 IM 机器人的「群聊」总表 | `owners/<账号>/<渠道>-chat-settings.json`（Telegram、Discord、钉钉、企业微信；飞书沿用 `feishu-group-settings.json`，同一形状）按机器人 → 群 ID（私聊共用一条 `@dm`）记用户单独改过的项目目录（只收侧栏本机项目）、模型路由、权限档、「群成员也能提问」、成员提问是否暂停与群名，以及 Telegram / 钉钉升级时是否已登记过旧群（`seeded`）；每个机器人最多 500 个群，全部改回跟随即删该群记录。不含消息、成员身份或凭证，原子替换写入 0600；损坏时按「没有按群设置」读取（群成员按平台默认，不会放宽）、保留原文件并拒绝覆写。见 `main/im/shared/chatSettingsStore.ts`。 |
| 插件引擎的模型列表 | `owners/<账号>/plugin-engine-models.json` 按插件引擎（`<插件实例>:<引擎 id>`）记它上次运行时报告的模型（id、显示名、说明、分组），供新建任务的模型选择器在引擎再次启动前直接显示，重启后保留；最多 32 个引擎、每个 200 个模型。不含消息、账号或凭证，原子写入，损坏按空读取并由下一次报告覆盖。见 `main/maker-host/pluginEngineModelCache.ts`。 |
| 插件引擎在模型供应商里的设置 | `owners/<账号>/plugin-engine-prefs.json` 按插件引擎（`<插件实例>:<引擎 id>`）记用户在「设置 → 模型供应商」改过的项：这台电脑上的显示名（≤64 字符）、在模型选择器中隐藏、停用、关闭的模型（≤200 个）；最多 256 个引擎、文件 ≤1 MiB。只记改过的项，恢复默认即删除，全部恢复后删除文件。不含凭证、消息或账号身份；显示名是用户输入，不进日志。跨进程锁内原子写入；缺失、损坏或形状不对按「没有设置」读取。与普通供应商的停用、排序、显示名文件分开存。见 `main/maker-host/plugin-engine-prefs-store.ts` 与 `plugin-engine-prefs-store.test.ts`。 |
| 插件引擎的账号（2026-11-23，未发布） | `owners/<账号>/plugin-engine-accounts.json` 按插件引擎（`<插件实例>:<引擎 id>`）记 Cindy 管理的账号：账号 id、暂停、并发上限、权重、分配策略、拿出的单独供应商与账号归属，以及任务与原生会话绑定的账号（最多 2 万条，新的在后）；另存插件最后确认的显示身份（`lastConfirmedIdentity`，邮箱、用户名或「API Key ····末四位」这类插件给的说明，≤320 字符）和重新登录中的身份守卫（`reloginIdentity`）。不含 Key、令牌或消息。`owners/<账号>/plugin-engine-account-cooling.json` 与内置账号冷却同格式、单独存放。每个 Cindy 加的账号在 `owners/<账号>/plugin-engine-accounts/<插件实例>/<引擎 id>/<账号 id>/` 有一个 0700 目录，由插件的外部 Agent 在里面保存该账号的登录与历史（Cindy 不读不写其内容）；插件原有的登录不在这里。用户在 Cindy 弹窗里填的 Key 只经 Main 交给插件 worker 一次，不落 Cindy 的文件、不进日志与模型、不经 device-link。移除账号只停止使用、保留目录；卸载插件删除它引擎的设置、绑定与目录，停用保留。见 `main/plugin-engine-accounts/{store,paths,runtime}.ts` 与 [插件引擎的账号](../product-rules/subscription-account-pools.md#插件引擎的账号2026-11-23-用户裁决未发布) |
| 自建中转服务（Mobile） | AsyncStorage `cindy.mobile.self-hosted-relay.v2.<账号>` 只存选择（中转地址、名称、主人公钥、本机设备 ID），不含秘密；设备凭证与 Ed25519 签名私钥合存为 `expo-secure-store` 的 `cindy.selfHostedRelay.credential.v2.<账号哈希>`，仅本机可读；普通构建限解锁时，CarPlay 构建限每次开机首次解锁后（范围与迁移见上方 Mobile 登录凭证）。没有签名私钥的 v1 记录不再使用，读到时尽力删除。见 `apps/mobile/src/device-link/selfHostedRelay.ts` |
| 自建中转服务（用户服务器） | 「部署到我的服务器」经 SSH 写入用户自己的服务器：`/opt/cindy-relay`（Node 运行环境与 `relay.mjs`）、`/var/lib/cindy-relay`（属 `cindy-relay` 系统用户、0700：设备凭证哈希与证书档案、Let's Encrypt 账户密钥、0600 原子发布的 `tls/material.json` 证书与 TLS 私钥、`status.json`）、`/etc/systemd/system/cindy-relay.service`。旧分立 PEM 文件仅在密钥配对且未过期时兼容读取；续期提交失败保留上一完整代次。主人凭证明文与主人私钥从不离开主人电脑；卸载前核对中转 ID 和主人公钥，匹配才删除。见 `device-link/selfHostedRelayDeploy.ts` |
| 本机应用 Agent 授权 | `owners/<owner-key>/local-agent/grants.json`，仅含令牌 SHA-256、自报应用资料、账号范围和按授权归属的原生恢复绑定，不存令牌明文、供应商凭据或消息。复用原子写入与恢复 helper；profile 根 `local-agent/host.lock` 复用跨进程锁，保证一个发现端点和写入者。开发连接码从当前服务内存按需生成，不新增公共实例登记或短码映射文件。临时输入与新授权的 Codex 运行历史在同一 owner 下的 `local-agent/clients/<grant-hash>/`；撤权同时关闭执行及工具入口，不允许跨授权恢复。协议与旧版兼容见 [本机应用接入](../local-agent-api.md) |
| 预创建 worktree 的取消标记          | `userData/worktree-cancelled-creations/<sessionId 的 SHA-256>`，空文件原子排他创建；不含路径、草稿或关联密钥。保留以拒绝重启后迟到的创建请求，不按超时删除。只在核实未被任务认领后写入。同路径加 `.lock` 是可释放的跨进程操作锁，复用既有锁协议；同一 profile、同一任务的创建登记与取消回收串行，拿不到锁不得确认回收完成。异步创建完成后、登记前再次核对取消标记                                               |
| Mobile 已取消创建的草稿             | 复用账号隔离的 durable outbox；持久创建流程先保存草稿、原项目目录和附件，再登记 reservation 和发送远端 worktree 创建；创建回包前暂停发件箱投递。回收确认后，`creation.cancelled` 与原项目目录先持久写入，再忘记回收账本。重建使用新远端 ID，`storageSessionId` 保持原 AsyncStorage 键和附件目录，通过单次记录写入提交；写入失败时原草稿仍可读。编辑页恢复目录时重新探测资格，不沿用旧 worktree 的资格或分支偏好 |
| 对话交给插件的文件副本 | `owners/<账号>/ghost-handoff/<插件实例键>/<uuid>/`：以清理后的原文件名（每段最多 64 字符、无保留字符与尾点、避开 Windows 保留名）存批准时读入的字节，便于用户在设置页打开目录后认出；`.cindy-handoff.json` 只含显示用原文件名、磁盘文件名、类型、大小、SHA-256 与时间，不含原路径。写入先落 `.tmp/<uuid>` 并刷盘后整目录改名；删除先改名进 `.tmp/del-*`。连续 7 天未使用（签发页面地址、页面读取、上传成功会顺延）后在访问时、启动后延迟清理及切换账号时删除，卸载随插件删除，换源随归档实例键搬走；每实例 512 MiB／200 个。见 `cindy-brain/handoffStore.ts` |
| 可丢弃的临时数据                    | `app.getPath('temp')` 或 `os.tmpdir()` 下的任务专属目录                                                                                                                                                                                                                                                                                                                                                         |
| 测试生成物                          | `os.tmpdir()` 下通过 `mkdtemp` 创建的独立目录，并在测试结束时清理                                                                                                                                                                                                                                                                                                                                               |
| Skill 卸载清理回执                  | `app.getPath('userData')/skillhub/uninstall-cleanups/<token>.json`，记录操作 owner、旧文件/注册/偏好身份与完成阶段；跨窗口和重启保留，当前 owner 重试完成后删除，不作为授权凭据。身份精度及版本兼容见下文「Skill 卸载回执的文件身份」 |
| 跨 profile 的 Cindy 内置 Skill 副本 | `app.getPath('appData')/Cindy/shared-system-skills`，只保存随应用发布、可由 bundle 重建的官方 Skill；Global、China、dev 与 isolated profile 共用稳定物理路径，更新和共享发现链接必须持有下述互斥锁                                                                                                                                                                                                              |
| 跨 profile 的共享 Skill 文件互斥    | `app.getPath('appData')/Cindy/shared-skill-mutation-locks`，仅存文件锁及未完成操作的 token/名称哈希，保证正式版/dev/isolated 共用；短期锁复用既有崩溃回收，持久屏障必须等对应清理完成后删除，读取损坏只阻止相关名称                                                                                                                                                                                             |
| 旧跨 profile 的 worktree 借用租约   | `app.getPath('appData')/Cindy/shared-worktree-runtime-leases`，内置模拟器下线后不再创建共享租约；回收器仍读取旧证据并重试已有 `.release` 回执。普通 Agent 的当前 profile 租约（`userData/worktree-runtime-leases`）照常创建与释放；持有它的主进程每 5 分钟刷新一次修改时间作为心跳（租约带 `heartbeatMs`）。租约只在显式释放后，或下列条件同时满足时不再保护：持有进程与记录的子进程都已不在（进程已退出，或该进程号已被启动更晚的进程复用：租约带持有进程自己的系统身份 `processIdentity` 时比对系统记录的启动时间，不受事后校时影响，旧租约与子进程比对租约最后修改时间；租约只由写入进程自己持有、不会被接管，因此不按进程名豁免；身份查询失败按仍在处理）；并且租约写于本次开机之前（留 10 分钟时钟余量），或最后一次心跳距今超过 1 小时（无心跳的旧客户端租约为 24 小时）。当前进程持有的租约、兼容的存活实例的租约始终保护。`.dev-instances` 里不支持租约协议的旧实例登记，在进程身份证明进程号被复用时不再一票否决；身份查询失败时，开机前登记的也按复用处理，POSIX 的 SingletonLock 仍要先核对进程身份。见 `worktree/runtimeLeases.ts` |
| worktree 回收记录与恢复内容 | `userData/worktree-recycle/<资源 id>.json` 与 `history/`，记录删除意图、Git 快照引用与重试状态。归档／删除时只把已跟踪改动和未被 `.gitignore` 排除的新文件存进 Git 快照（`refs/cindy/worktree-recovery/...`；被 `assume-unchanged`／`skip-worktree` 隐藏的已跟踪改动也会存入，只在临时索引里清除标记，稀疏检出中不在盘上的文件除外），被忽略的依赖、构建产物、缓存，以及 worktree 内未跟踪的嵌套 Git 仓库（`git clone`／`git init` 产生）不保存，恢复后需重装、重建或重新克隆。快照对象写进基础仓库的本地对象库：普通 push 不会带上，`push --mirror` 或整体复制 `.git` 会；恢复内容经 Git 的换行与符号链接转换（与 `git checkout` 一致），不保证逐字节相同。快照引用在恢复成功、被新快照取代时立即删除；任务删除后只在启动对账时删除（常规回收路径不读任务库），归档任务默认保留快照；用户明确选择丢弃时，只有归档时确认的检出内容与回收时相符，且目录回收成功后，才会释放快照引用。本次选择和待清理的引用都记入回收记录；对象由仓库自身 gc 回收。删除前对整棵树做最后一次核对，核对通过后才写入 `phase=removing` 与删除起点；此后不再重拍快照。续删只删除同时满足两点的文件：修改与创建时间都不晚于删除起点；路径在快照里，或在开始删除时记下的可丢弃路径（被忽略的文件、嵌套仓库）之下。可丢弃目录内部不再逐个检查时间：其中的内容本来就不保存，删除开始后新写入的同样不保存，也避免遍历依赖目录。可丢弃路径超过 2000 条时只按时间判断。保留原时间戳替换进已保存路径的内容无法识别。其余情况暂停删除。新客户端不再生成加密归档 `*.tar.gz.enc`；旧客户端记录里的归档照旧用于恢复；续删旧客户端的 `removing` 记录前要先验证归档能解密且完整，验证失败时保留目录，新客户端为仍完整的目录重拍快照后也会放弃旧归档；引用它的全部记录组均不含显式保留（`kept`）且均已确认同代次恢复（当前根记录 `restored`）、或均为已移除且全部所属任务在已知库中均已删除（非归档、非伙伴、非缺失，并在物理路径资源锁内重读日志与任务引用复核无并发恢复或阶段变化）的旧归档随启动对账释放，单个恢复记录或 `discardedSnapshot` 不推及共享同一归档的其他记录，证据不足一律保留；没有任何记录引用、超过 2 小时的归档在启动时删除，有记录读不出时整次跳过。旧客户端因失败暂停的请求（目录被替换、路径不受管等安全原因除外）升级后自动重试一次。目录身份用精确整数读取。编号在安全整数范围内沿用旧日志格式，超出范围的新记录使用 `bigint:dev:ino:birthtimeNs`。已舍入的旧编号会以 `legacy-identity-unprovable` 暂停自动回收，保留目录与恢复快照。用户主动恢复时允许与原数字格式逐字匹配，并继续核对 Git 或归档内容后采用精确身份。编号安全且创建时间为零时，逐字相同的身份沿用原行为。见 `worktree/managedRecycle.ts`、`restoreRecovery.ts`、`recycleJournal.ts` 与 `recycleMaintenance.ts` |
| 旧版 worktree 回收器兼容锁          | 不再创建新的跨 profile Git 锁；保留旧回执对 `<commonGitDir>/worktrees/<id>/locked` 及更早 `.worktree-keep` 的清理。仅当最后一个共享借用结束且自建文件身份和内容仍匹配时删除，不覆盖用户锁；失败沿用 `.release` 重试。支持精确的 `bigint:dev:ino:birthtimeNs` 身份；旧数字编号为 0 或超过安全整数范围时无法证明归属，保留锁但仍释放已结束的租约，避免 Windows 编号精度丢失误删用户替换文件 |
| 跨 profile 的 worktree 回收日志位置 | `app.getPath('appData')/Cindy/shared-worktree-recycle-journals`，仍按日志目录哈希发布原 profile 日志位置，兼容可能同时运行的旧客户端；新客户端不再读取其他 profile 的日志来借用工程。不复制恢复状态、不代替 owner 执行恢复                                                                                                                                                                                      |
| 供应商分享：分享者电脑上的受邀者用量 | `userData/remote-agent/provider-share-usage.json`，按（日期、分享、成员、Agent、供应商、模型）聚合 token 与轮次，行内 `byMember` 按组内电脑的键再分（2026-10-11 加；行键与合计不变，旧版本照常累计并原样写回，合计多出各台之和的部分算没区分电脑），原子替换写入，保留 400 天；只含服务端生成的分享与成员 id，不含昵称、对话或凭证。成员删除后保留（管理页不再显示），同一人重新加入时接续 |
| 供应商分享：额度/用量可见性 | `userData/owners/<账号>/provider-share-visibility.json`，按供应商记录独立 quota/usage 开关覆盖与撤销代次；默认关闭。复用 override settings 跨进程锁、原子写和损坏保留，读写核对当前账号。只存布尔设置及代次，不存额度、身份或凭证；见 `device-link/providerShareVisibility.ts` 及同名单测 |
| 供应商分享：分享者的用户备注 | `userData/owners/<账号>/provider-share-member-notes.json`，`notes` 按服务端成员 id 保存非空单行备注（最多 80 个 UTF-16 单元），空白保存删除对应 override；复用设置文件跨进程锁、现读与原子替换，写入前后核对账号。管理页及同账号管理的 `owned` 投影读取；分享者也可在本机管理页主动导出当前供应商的成员名单 CSV，包含完整分享成员 id、显示名、本人备注、分享 id、状态和采集时间，经 Main 校验来源与账号后由原生保存框选择目标路径。导出文件由用户保管，退出或切换账号不会删除；同目录随机临时文件以 0600 排他创建，成功发布后消失，失败时尽力清理。备注不进入服务端、受邀者目录或日志；未显示的成员记录保留，按原成员 id 接续。损坏文件保留并拒绝覆写。实现与回归见 `device-link/providerShareMemberNotes.ts`、`providerShareRosterExport.ts` 与 `__tests__/providerShareManagement.test.ts` 及备注同名单测 |
| 供应商分享：转分享的同意 | `userData/owners/<账号>/provider-share-reshare.json`，分享者电脑上记下受邀者的组所在电脑报来的、请求经组使用的人（`provider-sharing.md` §4.3）：服务端生成的分享与成员 id、那台组所在电脑的设备 id、组所在电脑给的不透明键、主人的决定与时间，以及组所在电脑转述的昵称与头像地址（只用于管理页认人，不进日志）。不含对话或凭证。原子替换写入；成员被删除或退出、启动后核对已不在这台的分享与成员时删除对应记录 |
| 供应商分享：短期审批弹窗归属 | `userData/owners/<账号>/provider-share-approval-windows.json`，只记供应商 id、生成端关注的供应商所在电脑 id、非秘密链接标识 `linkId`（随机邀请口令的 SHA-256 摘要）与七分钟截止时刻，不含链接口令、申请、配对码或身份。复用设置文件跨进程锁与原子替换；生成链接返回前完成保存，静默与关注均按链接区分。本机新链接仅清除旧版按供应商静默的窗口，不影响其它链接的精确归属。旧记录仍可读，无标识的旧关注只接无标识申请。完整应用重启的第一轮快照前恢复；远端读取使用新运行时的同账号只读管理通道，不恢复旧回调或重放写操作。过期记录读时忽略、下次写入清理；账号切换隔离，损坏文件保留且拒绝覆写。见 `device-link/providerShareApprovalWindows.ts`、`providerShareHost.ts` 与 `__tests__/providerShareApprovalWindows.test.ts` |
| 供应商组：本机组绑定待清理记录 | 复用 `userData/owners/<账号>/provider-group-prefs.json` 的可选 `bindingCleanups`，只记供应商 id、保留的组员键（整组删除为 null）、时间与不透明代次，不含消息、凭证或用户身份。与组修改共用文件锁和原子替换；组修改、清理回放与新绑定写入另共用同账号目录的 `provider-group-mutation.lock`（先取该锁，再取各文件锁），防止迟到清理误删新分配。账号切换或重启后仍使旧绑定失效；重新加入不撤销清理，多次移出的保留键取交集。新写绑定前先将旧绑定删除与解除记录原子提交，再按代次确认；写盘失败或确认中断保留意图重试，迟到确认不删除新一代记录。旧文件缺字段视为空，旧版写组设置保留未知根字段。见 `provider-group/store.ts`、`bindings.ts`、`managementScope.ts` 与 `__tests__/stores.test.ts` |
| 供应商组：本机组的绑定解除记录 | 复用 `userData/owners/<账号>/provider-group-bindings.json` 的可选 `released`，按任务 id 只记供应商 id 与解除时间，不含消息、凭证或用户身份。删组或移出组员时，与对应绑定删除共用文件锁和原子替换；账号切换前已提交的两部分一同保留。旧文件缺字段视为空，旧版写绑定保留未知根字段，升级后解除记录优先于旧版恢复的绑定；显式重新分配给同一个组时原子清除记录。其他解除路径仍读写 `provider-group-released.json`，读方合并两处记录；损坏绑定文件保留并拒绝覆写。见 `provider-group/bindings.ts` 与 `__tests__/stores.test.ts` |
| 供应商组：任务里选过「以后自动换号」 | `userData/owners/<账号>/provider-group-session-prefs.json` 的 `autoRebalance`，按任务 id 只记打开时间，不含消息、凭证或用户身份（provider-groups.md §6.2）。存在任务所在的电脑上，跨重启保留，不同步、不外发；最多 4000 条，超出丢最早的，上限 512 KB。原子替换写入；读不出或超限时保留原文件、按都没选过处理。降级旧版忽略这个文件。见 `provider-group/sessionPrefs.ts` |
| 供应商组：转分享待清空记录 | 复用 `userData/owners/<账号>/provider-group-prefs.json` 的可选 `reshareCleanups`，只含分享来的电脑逻辑 id 与随机清理代次，不含昵称、头像、对话或凭证。最后一个组引用移出时，与组设置在同一跨进程锁内原子写入；对端确认空名单后按代次删除，失败每分钟重试，重启继续，重新加入先清空旧同意。旧文件缺字段视为空，旧版改写组设置仍保留未知字段；损坏文件保留并拒绝覆写。见 `provider-group/store.ts` 与 `__tests__/stores.test.ts` |
| 供应商按使用方的用量 | `userData/owners/<账号>/provider-usage-by-party.json`，按（日期、供应商、使用方、设备 id、组内电脑的键、Agent、模型）聚合 token 与轮次。使用方：本机、同账号另一台电脑、经同账号组所在电脑转来的受邀者任务、本机经另一台电脑的组在别的组内电脑上运行的（只用来报告给那台组所在电脑）、同账号电脑报告来的（每次报告整体替换那台从某天起的行）；没有使用方字段的旧行按设备 id 推出。原子替换写入，保留 400 天；只含供应商 id、设备 id、组内电脑的键与模型名，不含对话或凭证。按账号存放（供应商 id 在不同账号下会重复），从开始记录起不补历史 |
| macOS 菜单栏余量设置 | `userData/menubar-settings.json`，本机偏好：是否显示、来源顺序与显隐、菜单栏文字、快见底通知、隐藏个人信息、统计范围；只含供应商 id，不含凭证或用量数值 |
| macOS 菜单栏 Cindy 余额样本 | `userData/owners/<账号>/menubar-credit-samples.json`，只记录观测到的余额数值与时间（按区域与币种分组），用于估算日均消耗；保留 30 天、原子替换写入，不含凭证或账号标识 |
| 记忆（Maker Memory 与伙伴记忆） | 普通项目：`userData/owners/<账号>/maker-memory/<范围目录>/`（记录 `*.md`、重建的 `MEMORY.md`、`meta.json`、检索库 `fts.db`），不写进用户的项目文件夹。V1 伙伴：`owners/<账号>/bots/<伙伴>/memories/`。V2 伙伴：伙伴项目里的 `bots/<伙伴>/workspace/.cindy/memory/`，记录与复制回执随项目 Git 记版本，派生文件由项目 `.gitignore` 排除；从项目外旧位置一次性复制（不覆盖、旧目录保留），完成回执 `bots/<伙伴>/project-memory-move.json`。该文件夹可被任务改动，宿主不顺着链接读写，`.cindy`／`.cindy/memory` 是链接时拒绝打开。不含凭证。见 `maker-host/maker-memory-host.ts`、`maker-ipc/botProjectMemory.ts`、`maker-ipc/botProjectMode.ts` |
| 云端伙伴同步状态 | `userData/owners/<账号>/companion-cloud/<sha256(端点\n主人 actor id)>.json`，只记伙伴的云端 actor id、1:1 房间 id、对话导入游标（本机消息时间与 id）、已上传资料的内容哈希与版本号、是否已交出主力电脑（本机副本隐藏、不跑伙伴项目的自动化）、接管后待重建上下文的标记；原子替换写入，读不出时从空开始并向服务器重新核对，不含凭证、消息正文或资料正文。见 `main/companion-cloud/state.ts` |
| 伙伴 V1→V2 升级（2026-11-08） | 每位伙伴一次：完成回执 `owners/<账号>/bots/<伙伴>/v2-migration.json`（全部步骤成功才写，失败下次启动重试）；V1 专用状态（`todos.v1.json`、`working-memory.json`、`nightly-learning.json`、`learning-history/`）移到同目录 `v1-archive/` 保留不删，转换前的例行任务定义与转换说明存为 `v1-archive/routines.json`、`routine-notes.json`，`workbench.json` 原位保留（关联项目仍用）并复制一份存档；未完成的旧待办、工作台事项与工作账本写进伙伴项目的 `workspace/CARRYOVER.md`，`AGENTS.md` 留一行指引。新伙伴仓库默认 `.gitignore` 排除存档、数据库与日志，以及凭证文件、虚拟环境与 worktree 目录；已有伙伴项目缺的这些条目连同记忆派生文件条目每位伙伴补一次，回执 `bots/<伙伴>/project-gitignore.json`（两份清单都补齐后才写），只追加不改原有行；补齐前宿主不给该项目记版本，也不拍影子保存点（`refs/cindy/savepoints`）。不含凭证。见 `maker-ipc/botV2Migration.ts`、`botV2Carryover.ts`、`botV1Routines.ts` |
| 伙伴已读位置 | `userData/owners/<账号>/bot-read-state.json`（electron-store），只存这台电脑上伙伴私聊（伙伴 id）、早期本机群（`group:<群 id>`）与私聊话题（`thread:<Session id>`）的已读时刻，最多 2000 条；只前进不后退，读不出时从空开始，不含消息正文或凭证。本机窗口、手机与其他电脑经远程资源 `read` 推进同一份；Renderer 另在 localStorage `cindy.bots.readState.v1.<账号>` 留副本供首帧读取。见 `main/maker-ipc/botReadStateStore.ts` |
| macOS 菜单栏 helper（开发构建） | `userData/menubar/`，开发时由 `swiftc` 编译的 helper 及其 wordmark 图片和源码哈希；打包版改用 `resources/tools/menubar/`，不在 userData 落盘 |
| 供应商分享：受邀者会话登记 | `userData/remote-agent/guest-sessions.json`（控制端摘要 → 本机侧任务与原生会话 id），只用来限制受邀者只能恢复自己的会话，并在分享删除时精确清理影子工作区、附件与会话记录 |
| 供应商分享：跨区域标记 | `userData/remote-agent/provider-share-regions.json`，账号摘要 → 对方区域；**不含凭证**。跨区连接凭证只在内存里，用新身份名片重新换取；没有标记的账号从不联系对方区域 |
| 供应商分享：受邀者对分享的本机偏好 | `userData/owners/<账号>/provider-share-guest-prefs.json`，分享 id → 分享所属区域与「信任 {分享者}」（凭证操作不再确认）；只存显式打开的项，在同路径 `.lock` 跨进程安全锁内重读、修改和原子替换，拿不到锁不保存。持有权切换使排队和在途写入失效；已进入文件系统的替换在新持有者保存前完成，不能覆盖其撤销。不含昵称、对话或凭证。退出分享或分享从已确认区域的权威名单里消失时立即在内存撤销，并取消对应的在途启用；清理落盘失败也不恢复信任。实现与回归见 `providerShareGuestPrefs.ts` 及其同名单测 |
| 语音输入声纹（生物特征） | `userData/owners/<账号>/voice-speaker-profile.json`，「识别我的声音」录入的声纹向量与录入时间，经 `safeStorage` 加密后整体落盘（钥匙串不可用时拒绝写入，不降级明文）；记录生成它的模型哈希，换模型后视为未录入。只在本机，不同步、不上传、不进日志（日志只记分数与次数）；用户删除即删文件。录入用的朗读音频只在内存中处理，不落盘 |
| 语音输入声纹识别模型 | `userData/voice-models/<哈希前缀>-<文件名>.onnx`，按内容哈希从区域 CDN 下载并在可见前校验 SHA-256；不含个人数据，本机所有账号共用。新版本模型下载完成后删除旧版本文件 |
| 离线语音识别模型 | `userData/voice-models/asr/<哈希前缀>-<文件名>`（SenseVoice 模型与词表），用户打开「离线语音识别」时按内容哈希从区域 CDN 下载，校验 SHA-256 后才可见；旁边的 `.verified` 记录通过校验时的文件身份，文件被替换或改动后不再采用并重新下载。单独子目录，避免与声纹模型的旧文件清理互删。不含个人数据，本机所有账号共用；新版本下载完成后删除旧版本文件 |
| Mobile 语音输入声纹（生物特征） | SecureStore（iOS 钥匙串 / Android Keystore）键 `xdt.voiceSpeakerProfile.v1.<账号 key 的 SHA-256 前 32 位>`，内容同 Desktop：声纹向量、录入时间与模型哈希；开关与灵敏度 override 在 AsyncStorage `cindy.mobile.voice-speaker-filter.v1.<账号 key>`。只在本机，不同步、不上传、不进日志；退出登录时随该账号的其他本机数据一起删除（模型文件保留）。删除前写 AsyncStorage `cindy.mobile.voice-speaker-filter.cleanup.v1.<账号 key>` 重试标记，不含声纹；失败时保留标记，启动、回到前台及该账号下次读写前重试，全部删除成功后才移除。标记落盘也失败时保留进程内重试，无法保证进程终止后的恢复；不因声纹删除失败阻止退出凭证清除。朗读音频只在内存中处理 |
| Mobile 语音输入声纹识别模型 | `cacheDirectory/voice-models/`，与 Desktop 同一组按内容哈希下载、校验 SHA-256 后才可见的文件；放缓存目录以免进入 iCloud / Android 备份。系统清理缓存后，下次语音输入发现缺失会在后台重新下载，本次不过滤 |
| Mobile 群聊图片已清除记录 | AsyncStorage `cindy.chat-media.purged-rooms.v1`（设备级）：失去访问后已从图片缓存里清掉的服务器群 ID 列表，最多 500 个，不含图片、地址或账号资料。图片缓存只能整体清空，而一直无法访问的群每次刷新都会再报一次；有了这份记录，同一个群只清一次，不再每次启动都清掉其他群的图片。该群再次可读或取图时移除记录（之后再失去访问仍会清空），退出登录或切换账号整体清空图片缓存时一并清空。读不到记录时照旧每次清空。见 `apps/mobile/src/chat/chatServerMediaCache.ts`、`MessageLoadingImage.tsx` |
| Mobile iOS 键盘停靠高度 | AsyncStorage `cindy.mobile.keyboard-docked-height.v2`（设备级，不分账号）：`{ 窗口宽度: [键盘高度, …] }`，每个宽度保留最近 6 次停稳的高度（整数，由旧到新；旧版本存的是单个历史最高值，读入时当作最旧的一条），只在 iOS 正常停靠键盘、且不在转屏后 1 秒内时更新，供系统发来异常键盘坐标时沿用其中最高值（见 `docs/dev-rules/mobile-development.md`「iOS 键盘坐标异常」）。不含用户内容，退出登录不清除。见 `apps/mobile/src/session/keyboardOverlap.ts` |
| 美元兑人民币参考汇率（Desktop） | `userData/cache/usd-cny-rate.json`：`{ version, rate, publishedAt }`，随 Model Access 目录下发的最近一次汇率，与账号无关，不含凭证。冷启动在目录返回前读回；读不到或内容不对时用兜底值 6.7，不影响任何功能。只接受发布时间不早于当前值的数据。见 `main/usage/usdCnyRateStore.ts` 与 `shared/usdCnyRate.ts` |
| 模型展示名缓存（Desktop） | Renderer localStorage `cindy:modelDisplayNames:v1:<dataOwnerId>`：按（执行设备、来源类型与 id、Agent、模型 ID）记权威目录查到的可读名，最多 200 条、48 KiB，按写入先后淘汰最旧的。只在目录尚未返回时供模型选择器 trigger 首帧显示，目录读取失败时不借用；显式来源只精确命中。不含凭证或对话内容。换账号或登出时删除上一账号的键，代次递增让旧窗口回写作废；存储读写失败只退回内存。见 `renderer/state/modelDisplayNameCache.ts` 与 `packages/maker-shared/src/modelNameCache.ts` |
| 模型展示名缓存（Mobile） | AsyncStorage `cindy.mobile.model-display-names.v1.<账号 key>`：内容、上限与读取口径同 Desktop，供任务与新建任务输入框的模型药丸在冷启动、刚换电脑时显示可读名。账号变化（含退出登录与切换账号）时删除上一账号的键。见 `apps/mobile/src/session/modelDisplayNameCache.ts` |
| 新电脑设置：上次迁移记录 | `userData/owners/<账号>/setup-migration-state.json`，只记上次迁移来源电脑的名称、完成时间、一次性清单（类别、显示名称、插件实例键或供应商 / MCP id、完成标记）与是否已关闭首次建议；不含密钥、令牌、凭证或设置值。复用设置文件跨进程锁与原子替换，账号切换按目录隔离，用户「关闭清单」后清空。快照只带「是否已配置」的布尔提示。用户勾选「密钥」且原电脑的人允许后，API Key / PAT 以一次性加密传来，在 Main 内存中解开后写入各自原有的 safeStorage 存储，不落其他文件（`docs/product-rules/new-device-setup-migration.md`） |
| iOS 桌面小组件数据 | App Group `group.<bundle id>`（与 expo-sharing 共用）里的 `usage-widget-snapshot.json`：每台电脑最近一次的余量与用量快照（已按电脑上「隐藏个人信息」打码，含账号名或邮箱前缀、余量、近 30 天用量与模型名）、「自动」所选电脑 id 与电脑名列表；不含凭证。同一 App Group 的 UserDefaults 键 `usageWidgetPins` 只记组件选中的电脑 id 与时间，超过 2 天的丢弃。App 在前台时整份原子替换写入；切换或退出账号时删除快照文件。见 `apps/mobile/modules/cindy-usage-widgets` 与 `plugins/usage-widgets` |
| Android 桌面小组件数据 | 应用私有 `noBackupFilesDir/usage-widget-snapshot.json`（不进 Android 自动备份），内容与 iOS 的 App Group 文件相同（已打码的余量与用量快照、「自动」所选电脑 id 与电脑名列表，不含凭证）；SharedPreferences `cindy-usage-widgets` 里 `computer.<组件 id>` 记组件选中的电脑，`usageWidgetPins` 记固定电脑 id 与时间（超过 2 天丢弃），删除组件时清理。切换或退出账号时删除快照文件，并清掉所有 `computer.` / `pinned.` / `hidden.` 与 `usageWidgetPins`（它们含上一个账号的电脑 id 与账号名），再重绘组件。见 `apps/mobile/modules/cindy-usage-widgets/android` |
| Windows 锁屏控制的系统服务程序 | `%ProgramFiles%\Cindy Remote Desktop\<安装目录哈希>\`,由「授权开启」的管理员提权步骤写入:两个原生 helper 与记录所属安装目录的 `install.txt`。目录与文件的所有者是 Administrators,只有 Administrators 与 SYSTEM 可写——SYSTEM 服务不能从用户可写的安装目录启动,否则本机任何普通进程都能换掉它。不含凭证、账号或对话。源码运行的开发版另将构建缓存放在 `userData/remote-desktop/development/<安装身份哈希>/`，只含本机编译产物与源码摘要；它仍复制到上述受保护目录后才注册服务。只有设置页的「移除服务」(同样需要管理员确认)会删除它;按安装目录分子目录,多份安装互不影响。见 `native/remote-desktop/windows-host/src/staging.rs`、`apps/desktop/src/main/remote-desktop/windowsHost.ts` 与 [`../remote-desktop.md`](../remote-desktop.md) |
| 自动化的飞书投递 | 当前账号目录下的 `scheduled-feishu-grants.json` 保存官方飞书的计划、原任务摘要、绑定与定义的指纹和确认代次（写入时清理已删除计划，再按最旧优先保留 1024 项）；`scheduled-feishu-runs.json` 按运行标识的摘要记录文字、卡片的送达结果，结果未知时保留原操作标识以核对重放（最近 1024 项）。每个文件上限 512 KiB，跨进程加锁、原子替换；无法读取或超限时保留原文件，不从中授权。无消息正文、凭证，旧客户端忽略。 |
| 新项目存放位置 | `userData/owners/<账号>/projects-root-settings.json`，只存用户在设置页或「新建项目…」弹窗里经原生选择框选定的目录（`directory`），未设置为 null；推荐位置（已登记可见项目最常见的父目录，否则 `~/Projects`）读取时推算，不写回文件。复用 override settings 跨进程锁、原子写入与损坏保留，选择框返回后核对账号未切换再写入。不含凭证或对话；见 `projects-root-settings.ts`、`mcp-integrations/projectManagement.ts`（`resolveProjectsRoot`）与 `createProjectFromTaskHost.ts` |
| 用户明确导出的文件                  | 用户选择或任务明确指定的目标路径                                                                                                                                                                                                                                                                                                                                                                                |

- worktree 启动维护（回收重试、旧归档清理、快照引用清理、审计与池恢复）在主窗口首帧、
  数据库及运行服务就绪后延迟 30 秒启动，不加入启动等待链；重复就绪通知与回收事件不能
  提前这次延迟。退出取消未开始的维护，窗口或数据库未就绪时不执行，维护错误按原有退避处理。
  快照与任务元数据按索引查找，每 128 项让出主线程；完整读取恢复记录后才允许清理，不能
  用不完整扫描推断引用无人使用。快照 Git 清理阶段最多安排 5 秒的工作，单次 Git 超时 1 秒，
  超时后的进程树收尾仍沿用 Git helper 的有界宽限期；剩余引用保留到下次启动再处理。
  该预算不包括异步元数据读取，也不强行中断正在执行的 worktree 删除。实现见
  `bootstrap-electron.ts`、`worktree/recycleMaintenance.ts`；回归见 `worktreeRecycleMaintenance.test.ts`。

- 内置 Skill 的官方身份只授予当前 manifest 已提交且指纹匹配的 bundle：`.active` 必须是
  指向该版本的合法链接，版本目录与 Skill 内容不能经替换的符号链接越界。物化失败或目录
  存在本身不构成官方身份；扫描、命令标记与 Learn 发现共用经验证的描述符。异常占位内容
  不覆盖、不认领。实现与回归见 `maker-host/built-in-skills.ts` 及其同名单测。

- 禁止把 `process.cwd()`、仓库根或源码目录作为 userData、凭证目录或临时目录的默认回退。
  特别不要写 `process.env.TEMP ?? process.cwd()` 一类跨平台会落入仓库的逻辑。
- 使用 `path.join`、`path.resolve` 和现有路径策略，不硬编码平台分隔符，不手拼 `~`、
  `%APPDATA%` 等平台目录。
- 共享 package 不直接依赖 Electron 来猜宿主目录；由 Desktop、Mobile 或测试显式注入路径。
- 新模块不得在 import 时创建目录、写文件或复制授权材料。文件系统副作用应在显式初始化
  或用户动作中发生，便于控制路径、失败语义和清理。
- 临时文件使用唯一目录或文件名，完成、失败和取消路径都应尽力清理；需要跨重启保留的
  内容不属于临时文件，应进入明确的 userData 存储与生命周期设计。
- 浏览器适配器的输入由实际调用任务的宿主文件代理打开，复核普通文件、大小和 bigint
  dev/ino 后，同一描述符用于读取和元数据检查；复制或外部转换器使用批准字节的调用内副本，
  不重开源路径。Desktop 不给适配器授予基于路径字符串的任务文件输出能力：已校验路径
  不能保证后续写入不跟随被替换的链接。直接落盘命令暂缓，生成返回链接、网页读取返回正文，
  需要保存时使用既有宿主文件工具。SSH 无本地根时拒绝读取，不使用控制端 cwd。诊断截图、跟踪、Cookie
  交接与媒体转换复用每次调用的唯一临时目录，调用结束时清理，不作为持久成果。
  实现见 `packages/opencli-vendor/cindy/host.ts` 与
  `apps/desktop/src/main/mcp-integrations/browser-backend/rsb-webview-upload-policy.ts`；
  回归见对应上传策略测试和 `packages/lizi-mcps/src/browser/opencli-recipes.test.ts`。

### Skill 卸载回执的文件身份

SkillHub 的后台对账和卸载回执共用 `skillhub/uninstallJournal.ts` 的文件身份读取。
新回执为 version 2，以十进制字符串保存 BigInt dev、ino 和 birthtimeNs，并区分链接本身与
跟随链接的来源；Windows 的大整数（含有符号值）不能先转成 Number。移入回收站前再次核验
操作目录项和来源，恢复流程只清理旧元数据或链接，不重复移入回收站。

读取 version 1 时，只有 dev／ino 都是安全整数、ino 非零，且原 Number birthtimeMs
与当前纳秒时间按 Node 的 seconds * 1000 + nanoseconds / 1e6 计算一致，才认可相同身份。
已证明缺失或替换的目录项可继续按旧恢复条件收尾：即使旧 dev／ino 不安全，只要当前
dev／ino 的旧 Number 投影、原 birthtimeMs、链接类型或已保存的 readlink 目标不匹配，
就已证明不是原项。操作项和发现链接共用完整条目判定；目标不可读时保留回执和屏障。
投影全部相同但旧身份精度不可证明时，保留数据、回执与原共享
mutation 屏障，不把跳过清理当成完成。completed 阶段只重试最终收尾，不重放身份相关副作用。
存量回执不批量转换，不改变 owner、批准、卸载授权或租约范围。

新 version 2 回执以 `deferIgnore: true` 保存自动同步退订意图，调用回收站前不写退订。
只有 removed 结果，或 prepared 的旧操作项已证明缺失，才先持久推进 removed 后提交退订；
prepared 的替换项仍存在时不新增退订，保留替换数据。偏好或收尾写失败时保留回执及屏障，
当前 owner 可继续恢复；原先已有的退订不改。已有回执没有此字段时沿原恢复判定；
仍兼容 `cancelledBeforeTrash: true` 的旧 v2 取消记录，只撤回该次新退订，不清理路径。

回退到只认识 version 1 的客户端时，version 2 回执会被拒绝读取，文件及共享屏障仍保留；
须前滚到支持 version 2 的客户端完成恢复，不降精度改写为旧格式。行为证据见
`skillhub/__tests__/installService.test.ts` 的落盘／重启恢复矩阵和
`registryReconciliation.test.ts` 的真实 rename／recreate 回归。

## Telegram 群准入记录

个人与伙伴 Telegram 连接复用宿主加密 KV，以连接前缀下的
`telegram-group-admission-v1` 保存 bot ID、绑定用户 ID、群 ID、群标题、邀请人名称与 ID、
批准/拒绝/待批状态和随机按钮 token；不存群消息正文。记录不是可关闭的偏好设置。
未知/损坏记录不授予群访问；先保存批准再反馈成功，保存失败保持未批准。
解绑先确认群准入记录已删除，无法确认则保持凭证、报存储错误并停止轮询。
后续凭证清理中途失败时，先确认已设下线标志，再恢复已动过的绑定信息，最后恢复 token。
已经删除的群准入记录不恢复。无法确认下线标志时，尝试删除 token；恢复不完整时仍报告解绑失败并停止轮询。
成员变更必须保存成功后才允许下次 getUpdates 确认消费；失败停止轮询并保留原 offset，
恢复连接时从 Telegram 重放该事件，不依赖尽力删除来撤销旧授权。
初始化和销毁都会丢弃准入缓存，确保宿主切换 Cindy 账号后重新读取当前账号记录。
换 bot 或绑定用户时不继承不匹配身份的记录。
实现与测试见 `packages/lizi-im/src/telegram/groupAdmission.ts`、`telegramIM.test.ts`。

## Review 清单

截图翻译语言覆盖存于 `userData/screenshot-translation-settings.json`，仅保存
`targetLanguage`，本机客户端共用，不含截图、识别文字或账号数据，不同步到其他设备。
复用 override settings 的跨进程锁和原子写；恢复「跟随界面语言」移除覆盖，
文件损坏时保留原文件并报告保存失败。实现与回归见
`main/region-screenshot/translationPreferences.ts` 及其同名单测。

1. 写入目标是否可能位于仓库、当前工作目录或被 Git 跟踪的路径？
2. 是否把真实凭证带入了测试、fixture、日志、错误或 Renderer？
3. 持久数据、临时数据和用户导出是否选择了正确的生命周期与目录？
4. 路径回退在 Windows、macOS 和 Linux 上是否都不会落入工作区？
5. package 是否由宿主注入路径，且初始化没有隐式写盘副作用？
6. 失败、取消和测试结束后，临时数据是否能安全清理？

命中凭证进入仓库或不受信任边界的改动必须阻断。验证命令按
[`desktop-development.md`](desktop-development.md) 或
[`mobile-development.md`](mobile-development.md) 选择，并为路径回退、清理和秘密不外泄补
定向测试。

## Cindy 托管的预装技能

随包技能的版本号 = `BUILT_IN_SKILLS_BUNDLE_VERSION_BASE` + `apps/desktop/resources/system-skills/_versions/`
下的 `*.md` 记录文件数，运行时从随包目录读取（`readBuiltInSkillsBundleVersion`）。随包技能字节
改变时在该目录新增一个记录文件（`YYYY-MM-DD-<主题>.md`，一行说明改了什么）；不改基数，不改、
不删、不重命名已有记录。版本号原先是每次改动都要加一的同一个整数（近 30 天改了 94 次），
任意两个改内置技能的 PR 都在那一行冲突；改成各加各的文件后不再写同一行，两个来源合成后的
版本号也自动高于任一来源。缺少记录目录或目录为空时运行时拒绝准备（不当作低版本处理，否则
会把本包的技能判为比已安装的旧，悄悄保留旧字节）。运行
`pnpm check:built-in-skills`，对照完整 Git 历史核验工作区实际字节（含未跟踪文件），
同版本不同内容或版本倒退会阻断；不会改 index、已安装技能或用户配置。检查在 CI 与
个人版 `check` 安装依赖前执行，不给普通 Forge 打包增加 Git 历史要求（源码压缩包与
浅克隆仍可打包，但不能声称通过此检查）。合成构建核验所有父分支，不能只和
merge-base 比较：两个来源各自到达同一个版本号时，合成结果必须更新——各自的记录文件合到一起后
自然满足；合并时若保留了旧式的 `BUILT_IN_SKILLS_BUNDLE_VERSION` 行，检查会阻断。可重复传
`--base-ref <ref>` 纳入额外基准（例如不在当前祖先链中的上一次个人构建）。需要完整
Git checkout；浅克隆先 `git fetch --unshallow`，不在缺失历史时假定核验通过。
`.gitattributes` 固定整个资源目录的原始字节，避免 Windows 换行转换复用同一个版本号。
该检查不改变运行时保留冲突版本、用户同名技能与用户修改的保护，也不打开跨 Harness 同步。

`cindy-plugin-creator` 从内置 bundle 13 起提供。核验旧 bundle 时只对这个尚未引入的技能
容许缺席；已记录的指纹以及 bundle 13 起的完整性要求不放宽。升级失败时保留旧 bundle
的已核验技能入口，成功后随同一 `.active` 指针发布新技能，不要求用户重新安装。

内置技能字节仍在 Cindy 的 `shared-system-skills` 中随应用版本管理，当前实例在
`<userData>/managed-agent-skills/cindy` 中建立私有入口。三套 Harness 分别通过本地
Claude plugin、Cindy 的 `CODEX_HOME/skills`、Pi 显式 `--skill` 加载；不再安装到
`~/.agents/skills` 或 `~/.claude/skills`。存量插件技能使用账号隔离的
`<ghost-install-state>/agent-skills`，继续只指向已批准快照。

运行期清单来自已验证的内置描述符与插件批准快照，不扫描私有投影目录中的占位内容。
三套 Harness 均加载核验后的物理来源；Codex 在默认及独立账号的 `CODEX_HOME` 中
逐个挂载这些技能，每次本地任务启动（包括复用 app-server）都刷新实际 home 的入口，
并通过原生 `skills/list forceReload` 清除旧发现缓存；刷新失败则不提交新线程。
投影函数统一要求每个托管来源为已建立或保持正确链接；缺失、冲突、扫描环及 I/O 错误
直接抛出，默认账号、独立账号和复用进程均不能把 warning 当作成功。用户技能兼容根
仍保留原有 warning 行为，用户实体目录及外来链接不被覆盖。
不将整个私有目录交给扫描器。Bot 的路径授权与
Claude/Pi 最终加载使用同一物理来源，目录别名重指不能替换已授权的技能。
Codex Bot 在刷新原生技能清单后，按启动时冻结的物理路径授权生成线程级开关；
刷新中新出现或未成功核验的技能默认禁用，无法定位路径的发现错误阻止线程启动。

Pi 将筛选后的物理来源链接到现有会话配置目录内，通过单个 `--skill` 目录参数交给
原生加载器；技能数量不会增加启动参数长度，`--no-skills` 的 Bot 白名单仍生效。
入口随会话配置目录一起回收；技能发现、路径解析和建链失败均走同一既有启动失败清理，撤销 MCP 会话路由与
权限临时文件，不新增全局目录或独立清理机制。

Claude 的插件技能不受 `skillOverrides` 控制，因此每个本地 Query 只将已启用且
符合 Bot 白名单的技能链接到临时插件入口；关闭 Query 时回收入口，源文件不变。

升级清理只删除可确认由 Cindy 创建的旧软链接，不删除目标内容、不覆盖用户同名
技能、不修改 Git ignore。旧版本 Cindy 实例仍可能重建旧链接，这是迁移的已知边界。

### 项目图标

`owners/<账号>/project-icons.json` 保存项目身份到 Emoji、`symbol:<名称>`、`text:<缩写>`
或规范 `cindy-media://blobs/<hash>.png` 地址的显式覆盖，最大 1MiB。
使用既有 override settings 跨进程锁与原子替换；损坏文件保留且拒绝覆盖。
名称继续使用现有项目别名表；组合编辑额外使用账号内的 `project-info-write.lock` 串行化，
别名事务失败补偿旧图标。恢复默认删除项目键，不在项目目录写文件。

用户图片通过统一媒体入库助手写入总仓，挂 `integration-cache` / `project-icon:<projectKey>` 引用，
`isCache: false` 防止有效用户图片按缓存淘汰。替换／恢复默认成功后释放旧引用，未引用字节交给既有回收器。
图片不在设置 JSON 内存 base64、不持久化控制端路径；读取只接受当前账号中已登记的项目身份。
实现：`main/projectIconStore.ts`、`projectInfoCore.ts`、`projectIconMedia.ts`。
