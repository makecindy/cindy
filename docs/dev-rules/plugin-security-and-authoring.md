# 插件运行时安全与存量兼容（红线）

> **读取时机**：修改 `.cindy` 插件运行时、沙箱、权限、receipt、manifest 或安装布局之前
> **适用路径**：`apps/desktop/src/main/cindy-brain/**`、`apps/desktop/src/main/plugin-*/**`、`packages/plugin-protocol/**`

- **存量插件兼容 = P0**：用户升级后什么都不做，已装/已批准/已启用插件必须照旧可用。新增字段/校验必须提供旧 receipt backfill 迁移与旧布局 fixture 升级测试，不得把“老数据缺新字段”当篡改拒绝。
- 新增运行时插件能力须为跨 Harness 基准能力并进权限投影；改插件基座的 PR 须白名单放行人明确 Approve。
- 插件宿主工具的批准凭据（receipt）须当次读盘校验，优先读目标实例。跨 `await`、执行写入或变更、返回结果及延迟投递时均重新读盘，校验不通过即拒绝。只可在同一无 `await` 的同步段内复用已验明的凭据；禁止跨调用缓存或以 mtime 替代校验。
- **插件写操作统一走 Cindy 原生工具授权（禁止客户端自建确认门）**：插件写工具须在清单中声明 `"approval": "each-call"`（只读工具 `"approval": "auto"`），执行前由 Cindy 统一授权层（`PermissionMode` 与 `ExecutionPolicyController`）裁决，业务权限由对应服务端直接校验；严禁插件把写工具标为 `"auto"` 后再自建确认卡、外部渠道文字确认流（如 `propose_changes_text` / `confirm_text_changes`）或 `cindy.confirm()` 拦写墙。

## 企业 BYOK 模型转发

`byokModelRelay` 仅申请 BYOK 安装授权；引擎须经 `PUT /harnesses` 上报 `available: true`，且生效的 `hostModelRouting.protocols` 包含 `anthropic-messages`。运行时路由整份覆盖静态声明，省略路由时使用静态声明，与普通宿主路由一致。插件拿不到密钥。首版仅支持来源为企业、由企业统一管理且使用 Anthropic Messages 格式的 BYOK 连接；个人自行配置的 BYOK 不在范围内。个人和企业使用的 Cindy AI 模型都不需要这项授权，也不受它控制。以后若扩大适用范围，必须用新的授权说明 key 让用户重新确认，不能沿用现有批准。需要配对企业 BYOK 时，生效的路由须省略 `providers` 或在名单中包含 `byok`。`byok` 只是供应商筛选条件，不代替批准、组织或模型授权，也不授予调用个人自定义供应商或 xAI 的资格。不能逐个列企业 BYOK ID，显式空数组仍会被拒绝。

`harnesses[].byokModelRelay` 单列安装和更新批准：手动安装只对声明且 receipt 明确记录的引擎有效。企业 BYOK 目录的管理员绑定是独立授权，仅本次运行当前账号成功获取目录、市场安装身份与声明均匹配时有效，不写入成员批准回执。绑定期间限制为对应供应商与模型；解绑即撤销所有依据绑定运行的会话。绑定无效时暂停授权，不卸载或改变安装归属；未取得服务端确认能力的实时目录不能认定解绑。解绑先停进程，停止等待超时则在进程退出后再次核对账号、实例与当前绑定，再决定是否卸载。只有纯桥接插件可以随绑定静默安装和批准；只批准 BYOK 引擎、必需执行入口和插件的确认框（`confirm`）。同时声明普通供应商路由、独立供应商、自带模型或账号的插件不属于纯桥接，首次安装或需要新增批准走成员显式审阅；已批准的能力不因绑定而撤回、扩大或要求重新确认。桥接插件可在 `network.hosts` 声明 1–8 个具体公网域名。新包按原始 ASCII 检查（支持合法 Punycode），再去掉首尾空白、转小写，规范化后重复的域名不接受；只判断 ICANN 公共后缀，私有后缀不参与判断（例如 `sample.github.io` 的具体主机允许），拒绝 IP、通配符、未委派或本机后缀，以及 `.onion`、`.arpa`。静默交付不授予一般联网；Cindy 仅在成员确认本次下载后才请求该域名，仍校验公网地址，不跨域重定向。插件可先调用 `downloads.confirm`，确认后拿到只绑定当前文件参数、实例、批准状态与账号的一次性 `start()`（5 分钟有效）；直接下载未经成员批准的域名仍走宿主默认确认。安装回执将待确认下载的域名与已批准的联网域名分开；不更改旧回执。一般联网仍需成员从模型行发起现有安装审阅，其他独立权限不自动授予。确认后的安装仍由供应商管理，成员批准与绑定授权独立，已有批准不被扩张。供应商管理的安装通过市场既有校验与账本交付，不接管成员原安装，不使用成员退订记录作为绑定授权。复用实时企业来源判定，只认非 root 的当前企业市场安装或明确的当前企业 Forge 自测；不把 legacy 或普通引擎批准移作授权。企业 BYOK 密钥仅在 Main 向目录指定的 HTTPS 上游注入。回环连接持有的是包装进程生命周期内的临时通行凭证，不能换取真实密钥，也不是通用 HTTP 代理。拒绝其它组织，并将请求模型改写为任务当次获准的模型；第一版不支持在其它电脑上执行（含供应商分享借用）。对本机任务的同账号远程操作与共享访客输入走现有任务权限，始终以本机当前账号复核企业 BYOK 模型授权；没有存量迁移。不变更 Node 插件同系统用户权限的既有信任模型。统一的宿主模型路由环境变量、撤销和兼容性见 [插件引擎协议](protocol-compatibility.md#本机企业-byok-模型转发)。

## 旧 Forge 实例的显式原位更新

无 namespace、迁移状态仍为 pending 的旧 Forge 实例，可以由用户明确要求的 `ghost_forge_install` 原位更新。条件：同 ghostId 只有一个 active 实例；原批准回执仍是 agent-forge；实例键、物理裸目录、revision、原包来源哈希和已批准清单互相一致；没有市场来源，也没有发布者降级或其他换源。满足时复用同实例更新事务，保持 namespace 缺省、pending 状态、原数据标识、配置和账号，不推断归属、不换源归档，也不记录调试身份确认。旧实例前缀匹配当前组织时会取得组织 OIDC，所以组织成员的新清单只要声明了 `oidc-token`，每次更新都按企业自测要求展示插件信息与精确请求域名并经用户确认，取消则不落位；个人身份不弹此确认。传了 `install_copy` 或 `namespace` 时不走本例外；`target_instance_id` 只能指向这个旧实例本身。

确认前冻结原实例 revision 和来源哈希，持 owner 租约和安装锁后复核，Manager 写包前再复核一次。账号、实例或回执变化，并发更新、包替换或来源冲突，都拒绝旧请求。新包仍按原安装权限、Broker/OIDC、OAuth 客户端变更和技能快照规则处理，不提升 trust；普通手动导入继续按 manual 通道换源，不能借本例外保留 Forge 资格。原回执的 packageSha256 是归档来源指纹，不能从已展开文件反算：旧清单核对 approved 投影，新包字节核对 inspect/pack 哈希。回归见 `legacyForgeUpdate.test.ts`。

## 本地开发插件（Forge）安装确认「始终允许」

- 仅 `ghost_forge_install` 发起、未发生换源（`!sourceChanged`）、无运行中插件引擎任务（`runningEngineTurnCount === 0`）且具备规范源码目录（`canonicalSourceDir`）的 `cindy.plugin.install` 确认卡下发精确 suggestion token `PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE`（`destination: 'localSettings'`）；市场、自定义市场与手动导入卡不提供该选项。
- 授予来源在 `interactionResolveOrigin` 强校验，拒绝 `sharedTask` 访客、受限远控（`scopedPeer`）、非可信本地渲染进程及未下发该 token 的请求；仅本机用户及本人自控远端可授予。
- 授权按当前账号隔离持久化（`plugin-forge-auto-consent.json`），双向绑定 `storagePart + canonicalSourceDir`；后续自动免弹窗前须同时校验既有已批准 receipt 的 `installOrigin === 'agent-forge'`、`!sourceChanged`、`runningEngineTurnCount === 0` 及源码目录一致，防止无关目录冒充同 `ghost_id` 静默覆盖。
- 命中免确认仍生成带真实 `packageSha256` 与 `receiverApprovalToken` 指纹的 `mode: 'confirmed'` 决策，确保安装锁内 `assertGhostInstallConsent` 复核与 `verifyGhostPackageApproval` 全量能力写入不旁路；并发挂起的多张确认卡在首张落位后按 `allow` 信号收起并重读最新受体最多重试 1 次。
- 卸载插件、换源覆盖或非 `agent-forge` 通道覆盖时自动清理对应记录；企业 OIDC 调试身份确认（`confirmForgeOidcInstall`）与工作目录外访问确认（`ghost_grant_confirm`）保持独立不豁免。

## 媒体直调（`media_request`）中的 `image.edit`

- `cindy.models: ["media_request"]` 覆盖 `image.edit`，已获准 `media_request` 的存量插件升级宿主后免重弹窗即可调用，旧宿主按不支持该操作返回 `INVALID_INPUT`；模型准入按 `image.edit` 能力过滤，计费与 `image.generate` 同口径并在提交前准备。
- 同步 JSON Guide（`bodyEncoding` 缺省或为 `'json'`）由插件按 Guide 把参考图放进 `body`（禁止同时传 `files`），Host 仅校验模型、大小上限、计费并转发；异步 `image.edit` Guide 一律在准备计费与出站前拒绝并返回 `UNAVAILABLE`。
- 同步 multipart Guide（`bodyEncoding === 'multipart'`）复用 `audio.transcribe` 同套受管媒体安全模型：普通表单字段置于 `body`（仅允许字符串、有限数字、布尔值，跳过 `null`/`undefined`，禁止嵌套对象、数组或与文件 `bodyField`/`formField` 重名），图片引用置于顶层 `files`（键为 Guide `multipartFiles[].bodyField`，值为 64 位十六进制受管媒体 hash 或按序排列的非空数组，严禁本地路径）。Host 仅解析当前插件有权访问的受管媒体，使用 `lstat`/`fstat` 文件身份校验与 `O_NOFOLLOW`、`isCurrent()` 复核与有界读取，`sniffMediaMime` 仅放行 `image/png`/`image/jpeg`/`image/webp`/`image/gif`，严格遵循 `multipartFiles` 映射（`formField`、`kind === 'image'`、`maxItems`）与多图顺序；走 Guide 的请求与响应大小分别受 `Math.min(128 MiB, maxRequestBytes)` 与 `Math.min(64 MiB, maxResponseBytes)` 约束（无 Guide 路径保持 32 MiB 默认上限），任何无效输入、越权、超限或状态失效均在准备计费和出站前拒绝。
