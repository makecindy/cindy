# 新电脑设置：迁移助理

> **读取时机**：修改「迁移助理」（从其他电脑迁移）的入口、迁移范围、`maker:setup-snapshot` /
> `maker:setup-transfer` 协议、计划与应用规则、一次性配置清单，或新增一类可迁移的设置前。
> **适用路径**：`apps/desktop/src/main/setup-migration/**`、
> `apps/desktop/src/renderer/features/setup-migration/**`、
> `apps/desktop/src/renderer/components/settings/SetupMigrationSection.tsx`、
> `apps/desktop/src/shared/setupMigration.ts`、`packages/device-link/src/**/{setupSnapshot,setupTransfer}*`、
> `apps/desktop/src/main/remote-ssh/**/setupMigrationSsh*`、`apps/desktop/scripts/fixtures/setup-migration/**`
> **相关规则**：跨电脑通道见 [`../dev-rules/remote-and-mobile-adaptation.md`](../dev-rules/remote-and-mobile-adaptation.md)，
> 凭证边界见 [`../dev-rules/credentials-and-local-storage.md`](../dev-rules/credentials-and-local-storage.md)，
> 插件安装确认见 [`../dev-rules/plugin-security-and-authoring.md`](../dev-rules/plugin-security-and-authoring.md) §3.1。

## 1. 用户心智

像新 Mac 登录 Apple ID 后「从另一台 Mac 迁移」：在新电脑上登录同一个 Cindy 账号，选一台
已经用顺手的电脑，把它的插件、技能、设置和连接一次搬过来。API Key 等密钥在那台电脑上有人点
「允许」后一起复制；SSH 服务器由那台电脑为新电脑的新密钥授权并测通。真正必须在这台电脑上做的事
（重新登录账号、授予系统权限）列成一份清单，可以「依次完成」逐项跳到对应设置页。

- **入口**：功能名称统一为「迁移助理」，有两个入口，打开的是同一个窗口。
  - **开始引导里的「从旧电脑迁移」**：用户在这台电脑上首次登录后出现的开始引导
    （见 [`first-run-guide.md`](first-run-guide.md)）在判定「这是老用户、旧电脑上有值得迁移的内容」
    时，以迁移这一步开头，展示就绪来源的名称与非敏感数量摘要，由用户点「从「xxx」迁移」直达审阅页
    （有多台设备时也可点「选择其他电脑」）。判定须同时满足：这台电脑看起来是新电脑（没有用户自己装的
    插件、自定义供应商和自定义 MCP）；同账号有另一台此刻可读取的电脑；读到的快照里有值得迁移的内容——
    用户自己装的市场插件、技能、自定义供应商、内置 OAuth 订阅连接、自定义 MCP、SSH 服务器、IM 频道
    或已保存的内置工具 Key 至少一项。只改过设置或界面偏好不算。判定最多读取 3 台最近在线的电脑，
    读到的非秘密快照可在 Main 内存中按账号短时缓存 60 秒且仅消费一次，避免用户紧接着打开迁移助理时
    二次拉取（失败重读或显式刷新时绕过缓存）；快照不落盘。若同账号存在其他桌面设备但此刻全部不可达，
    仍按老用户路径在引导页列出设备状态并提供「刷新检测」，同时记下 `pendingMigrationOffer`，待后续
    启动且旧电脑上线时通过底部轻提示条补提醒一次。进入设置页不触发判定。
  - **设置入口**：设置 → 通用 →「迁移助理」→「打开迁移助理」，位于通用页靠后（实验功能之前），
    不占首位；上次迁移留下的一次性清单仍显示在这里。入口只写一句描述：在一台新电脑上，把其他
    旧机器上 Cindy 所有接入的功能、插件和设置复制过来，成为成品能用。实际迁移范围仍以下文第 2 节为准。

  打开选择来源页时：若当前恰好只有 1 台可用来源，默认选中该来源（用户仍需点击下一步确认）；若有 2 台及以上可用来源则不预选，须由用户显式选择。从开始引导的「从「xxx」迁移」直达时跳过选来源直接读取该来源的审阅计划。来源失效时清空选中且不得自动替换为另一台。界面明确接收端与来源；同名设备沿用设备目录的名称消歧，不把多个共享同一设备身份的进程虚构成不同来源。
- **前提**：两台电脑都登录同一账号、都在线；被读取的电脑开启了「允许同账号设备控制本机」
  （与远程控制同一个开关，不新增授权）；两台都是支持本功能的版本。
- **保留原电脑的配置与凭证值**：快照不携带配置写入指令，复制密钥不删除或替换原电脑的凭证值。
  原有存储在读取旧明文 MCP 请求头时仍可能将其加密回写；“只读快照”不保证底层零磁盘写入，
  该转换的失败与历史数据边界见第 3 节。SSH 一步只在原电脑能连上的服务器的
  `authorized_keys` 末尾追加新电脑的公钥（已存在则不动）。

## 2. 迁移范围

| 类别 | 处理 | 说明 |
|---|---|---|
| 插件市场插件（含组织插件、默认下发插件） | 自动安装 | 用这台电脑的市场按 `pluginId` 重新下载、校验、落位，版本取这台电脑市场的当前版本；保持原电脑的启用/停用 |
| 自定义 Git 插件市场及其插件 | 自动添加后安装 | 只迁移不含凭证的 https / ssh 地址；带 token 的地址与本地文件夹市场列入清单 |
| 本地导入 / Forge 插件 | 清单 | 只有安装目录，没有可重建的来源；提示在原电脑导出 `.cindy` |
| SkillHub 技能 | 自动安装 | 按名称与目录范围安装最新版；保持原电脑的停用状态。这台电脑已装的同名技能只同步启用/停用 |
| 手写 / 导入 / 学习得到的技能 | 原电脑允许后加密直传（v2）；旧端回落清单 | 复用 `maker:setup-transfer` 单次人确认与 6 位校验码；按需用 `zipPacker` 打包（单包上限 10 MB）、700 KB 分块、独立 AAD 加密传输，目标端校验 SHA-256 与技能名后走既有 `importLocalSkill` 落位（不覆盖同名技能），并同步启停。超限、无效或失败项回落到一次性清单；旧版来源（v1）直接列入清单 |
| 设置（29 组，见 `settingsGroups.ts`） | 自动写入 | 只复制原电脑**改过**的值；这台电脑已改过的键一律保留。`appShortcuts` 仅在同平台间迁移并逐项走冲突校验；`menubar` 剥离绑定他机的 `remote:*` 条目；`windowBehavior` 排除 `awayGuard` 与 `awayGuardDelaySeconds`；`browserBackend` 排除 `useRealProfile` 隐私授权；`pluginConcurrency` 排除旧 `overrides` |
| 界面偏好（主题、语言、通知、对话显示、侧栏布局、返回窗口时的误点保护、实验开关、自定义提示等） | 自动写入 | 白名单见 `shared/setupMigration.ts`；审阅时按本机 `localStorage` 比对区分待迁移 / 已保留 / 已一致；只写这台电脑没有设过的键；自定义提示只迁移当前账号自己的；写入后需刷新界面。误点保护的开关与 Windows 点击处理以界面存储为准，设置文件里的同名值只供 macOS 建窗读取，两处一起迁移 |
| 内置工具开关 | 自动写入 | 「自动操作」（`computer-use`）与 Android 自动化（`android-automation`）需要本机系统/ADB 权限，分别列入清单 |
| 内置 OAuth 订阅供应商（Anthropic、OpenAI、xAI 等） | 清单 | 快照 `hints.builtinOAuthProviders` 只报已连接的内置供应商 ID 与名称（不含凭证），目标电脑未连接时列入 `provider-sign-in` 清单并直达对应连接页 |
| 自定义模型供应商、自定义 MCP | 自动创建；勾选「密钥」时连同密钥 | 快照本身不含密钥：MCP 的请求头与地址中的用户名、密码、查询参数，供应商 runtime 的 `baseUrl` / `modelsUrl` / 请求路径、模型路由地址与 OAuth 端点里的用户名、密码、查询参数和片段都不进快照（只在导出边界处理，不限制本机配置）。勾选「密钥」且原电脑允许后，非 OAuth 供应商（含 `auth: 'none'` 但 URL 带凭据的连接）与 MCP 按原样（含地址、请求头、Key / 访问令牌）由 Main 创建，URL 凭据完整写入后自动完成 `provider-connection` 清单项；没有复制到的仍按快照创建，密钥列入清单。OAuth / 订阅登录的连接一律重新登录。本机回环地址的本地模型与本地 MCP（如 `127.0.0.1`）均列入清单，不复制失效地址 |
| 内置工具与插件的 API Key（Brave、Tavily、Mivo、Gemini、OpenAI 图像；插件声明由用户填写的 Key / PAT） | 勾选「密钥」时复制 | 只写这台电脑还没有的；仅请求本机已装且尚未配齐的插件、或本轮已勾选安装的插件（未勾选插件绝不索取密钥）。审阅数量只计原电脑实际保存了用户 Key 且本机尚未配齐的插件，OAuth 登录或配置就绪不算密钥；旧快照没有此标记时不推断。插件 OAuth 账号、登录邮箱派生、主机托管凭证、xAI 订阅登录与语音识别凭证不复制 |
| 允许同账号设备控制本机、保持电脑唤醒 | 可选开启 | 只在原电脑开着、这台电脑关着时出现，默认勾选，用户可取消；从不替用户关闭 |
| 远程桌面 | 清单 | 需要单独开启并授予屏幕录制权限 |
| IM 机器人（个人机器人、`bot-im-connections` 伙伴机器人与官方渠道：Telegram、飞书、企业微信、钉钉、Discord、Slack、iMessage、X 等） | 清单 | 凭证不迁移；同一机器人同时只在一台电脑收消息 |
| SSH 服务器（Cindy 列出的主机，含 `~/.ssh/config` 中的） | 自动添加并测通 | 只迁移别名、地址、端口、用户与原电脑已信任的主机指纹；`ProxyCommand` 等会在本机执行命令的字段与密钥路径不迁移，回环地址不迁移。新电脑生成自己的 ed25519 密钥，原电脑在人允许后用已有连接把新公钥追加到各服务器，新电脑以新密钥写入 Cindy 的 SSH 文件并逐台连接一次；连通性校验失败时回滚未验证的别名（若回滚失败则标记为未验证，仅在实时连接就绪后自动完成）并列入清单，确保不误判完成且支持重跑。私钥不离开各自的电脑 |
| 伙伴、记忆、伙伴技能、伙伴项目规则与自动化定义 | 已随账号同步 | 见 [`cloud-companions.md`](cloud-companions.md)，本功能不重复处理 |
| 任务 | 不迁移 | 需要时用任务菜单「复制到其他电脑」 |
| 定时任务、项目目录、工作目录、窗口布局、麦克风与手柄、浏览器资料、声纹 | 不迁移 | 绑定电脑、绝对路径或硬件，或按规则只留本机 |
| 伙伴模型链 | 不迁移 | 规则：模型候选链引用主力电脑的连接，不跨电脑复用 |

MCP 配置创建成功与全部凭证复制成功是不同结果。配置已保存后，即使 token 写入或运行期刷新失败，
也保留已创建配置并逐项显示失败；同轮界面不再创建一次，不自动删除配置、覆盖已有连接或重试。
跨机密钥请求失败时，尚未创建且本次明确请求凭证的连接保持待迁移，不提前写入缺少凭证的配置。
「重试失败项」重新读取来源后，若还可重试密钥，则先回审阅页，只勾选仍待迁移的失败项；用户可
重新发起原电脑确认，也可取消「密钥」只迁移配置。插件未装好而无处保存的密钥算失败，不因其他
密钥已写入而视作全部完成。

MCP 密钥清单只在本轮取得种类已知、非 URL 的完整复制证据时自动完成；所需 bearer 必须写入成功，
所需请求头必须已随配置保存。旧快照或种类未知、URL 相关项仍需手动核对并完成，不能凭目标上
原有的孤立 token 推断本轮成功。未选择密钥不产生复制证据；已有的手动完成与旧完成状态保留。

## 3. 不变量

1. **秘密只在人允许后、只以一次性加密离开原电脑。** 快照只含非秘密配置与「是否已配置」的布尔
   提示。API Key / PAT 只在新电脑勾选「密钥」、原电脑的人在本机弹窗里点「允许」后复制：弹窗列出
   请求电脑、每一项名称（取自原电脑自己的数据）与六位校验码，两台电脑显示同一校验码并展示 2 分钟倒计时；
   若原电脑窗口不在前台则同步弹出系统通知提醒；2 分钟无人回应即拒绝；同一时间只处理一个请求。
   执行迁移时，跨机传输确认优先于耗时的插件/技能下载先发起（让用户在屏幕前第一时间完成确认，并先拉取
   本地技能包），解开后的密钥写入仍在插件安装完成后执行以确保新装插件拿到对应密钥。密钥以本次请求的临时 X25519 公钥加密（HKDF-SHA256 +
   AES-256-GCM），只在新电脑 Main 内存中解开后写入各自原有的安全存储，不进入渲染进程、日志、
   清单或界面。自定义 MCP 请求头由原有 CRUD 在 Main 用系统 `safeStorage` 加密后与配置原子写入
   数据库；普通设置页、迁移与运行期读取共用此入口。旧明文行读取时转换，加密或写入失败保留
   原数据并报错，不以空请求头掩盖失败。存量备份、SQLite 旧页与历史 WAL 不承诺被此转换擦除。转发请求的中转与插件授权相同，仍是信任根之一。OAuth 刷新令牌会轮换，复制到两台
   电脑会互相作废；Claude 订阅凭证按「Claude 订阅只经 Claude Code 自己的登录」不得读取或中转；
   IM 凭证同一机器人只能在一台电脑接收。这些一律不复制，改为新电脑上的「依次完成」清单。SSH
   私钥从不复制。
2. **快照不提供写入动作，迁移配置写入发生在新电脑。** 快照通道只有 `caps` / `snapshot` 两个
   动作；迁移的安装和配置写入走新电脑原有的安装器、设置存储与设置页 API，沿用它们的锁、
   校验、规范化与刷新。来源存储读取时的旧明文加密转换仍按上一条处理；确认弹窗的 MCP 名称
   查询只读 id/name，不读取或解密请求头，也不触发该转换。没有通用导入、裸写库或任意路径
   写入。SSH 一步另由原电脑在人允许后，只在
   请求里列出的、它已能连上的服务器上追加一行新电脑的 ed25519 公钥。
3. **插件权限一次确认，按真实包复核。** 计划里每个插件的权限由这台电脑的 Main 按市场
   release 的 manifest 计算；用户在迁移窗口里看过并确认后，安装时只有真实包算出的权限与
   确认时完全一致才视为已确认；任何不一致（版本变化、来自刚添加的自定义市场）回落到普通的
   逐个确认。确认结论仍由安装锁内的 `assertGhostInstallConsent` 绑定包摘要。
4. **不覆盖这台电脑已改过的设置。** 只写原电脑改过、这台电脑没改过的键；读取这台电脑的最新自定义键、
   排除已改过的键和写入在同一把跨进程写锁内完成，预览后用户或其他进程又改过的键同样保留。原电脑上与默认值相同的显式选择仍按显式写入。
5. **访问开关只开不关。** 「允许同账号设备控制本机」「保持电脑唤醒」只在原电脑开着时出现，
   作为单独一行由用户确认；迁移从不关闭这台电脑的任何访问开关。
6. **账号与窗口绑定。** 计划绑定发起预览的账号与窗口，30 分钟内有效、只能应用一次；
   切换账号后剩余项目以 `SETUP_PLAN_EXPIRED` 停止，已完成的项目不回滚。界面侧负责的项目
   （供应商、MCP、内置工具、访问开关、界面偏好）同样先经 Main 校验计划，校验失败则一项都不写。
7. **单项失败不影响其他项。** 每一项各自返回 `done / skipped / failed` 与错误码，完成页逐项
   说明，并提供由用户主动触发的「重试失败项」（重新拉取最新计划并只勾选仍需迁移的失败项）；不自动重试会产生副作用的写入。
   只有同一来源设备的重跑才合并先前的清单；设备改名不影响识别，同名但不同设备、旧记录无来源设备 ID 时不合并。

## 4. 协议与兼容

- 通道：`maker:setup-snapshot`（`packages/device-link/src/setupSnapshot.ts`），同账号、
  被读取端开启远程控制、未被撤销；共享任务访客与供应商分享受邀者在 dispatch 拒绝。
- 快照单帧上限约 1.5 MB；超出时依次丢弃界面偏好、供应商、设置、技能并标记为本次未读到。
- 旧版本被读取端返回 `CHANNEL_NOT_ALLOWED` → 提示更新那台电脑（`SETUP_SOURCE_OUTDATED`），
  不回退到其他通道。快照字段只追加；未知字段与未知设置组在新电脑上忽略。插件 `hasUserSecrets` 只表示已保存用户密钥的存在性，不读取密钥值；缺失时不把 `setupReady` 当作密钥。中转与自建中转仍透明转发，无服务端适配。
- v1 MCP 快照可选追加 `credentialKinds: { bearer, headers, url }`，三个字段均为布尔事实，不含
  凭证值；旧 `hasToken` 保持三者任一存在的合并含义。新端仅接受字段完整、类型正确且与
  `hasToken` 一致的事实；缺失、畸形或矛盾时按种类未知处理，不从旧布尔位猜测。旧端可忽略
  新字段，不新增协议版本、通道或权限。URL 被快照剥离不代表 URL 凭证已复制完成。
- 迁移专用的 Main 内部创建回执分别记录 `configurationSaved`、token 的
  `not-requested / saved / failed` 与受限的 `refreshError`；不改变公开 create 的 `{ ok: true }`
  或旧 Main 创建入口的返回契约。配置已保存即进入 `handledKeys`，但结果仍可为失败：token
  写入失败与刷新失败分别保留，界面过滤已处理项，避免再次创建掩盖原错。状态保存失败仍使
  apply 拒绝，界面停止后续创建；不保证跨数据库、凭证文件与状态文件的事务或自动回滚。
  清单内部持久化的 `mcpCredentialsCopied` 只接受 MCP 密钥项的 `true`，不是外部授权凭证；
  它表示本轮复制证据，不等同运行期刷新成功，也不撤销旧的手动完成状态。
- 密钥、SSH 与本地技能：`maker:setup-transfer`（`packages/device-link/src/setupTransfer.ts`），
  v1 支持 `caps` 与 `transfer` 两个动作（一次请求同时带密钥项与 SSH 主机）；v2 在同一通道向后兼容追加
  `transfer.skills` 授权、按需分块拉取 `skill-chunk` 与清理 `skill-done`（5 分钟短生命周期内存授权、
  同一时间仅一份活动授权、单包上限 10 MB、每块 700 KB、独立 HKDF info 与 AAD 域隔离）。
  同账号、共享任务访客与供应商分享受邀者在 dispatch 拒绝；超时 5 分钟（含最多 2 分钟等人确认）。
  快照的 `transfer` 字段声明原电脑支持的版本（v2=2，v1=1）：旧 v1 目标与 v2 来源互通（忽略可选字段）；
  v2 目标面对 v1 来源时自动把本地技能回落到清单。
- 快照字段只追加：`hints.builtinOAuthProviders` 为 v1 可选数组，列出原电脑已连接的内置 OAuth 供应商（仅 `{ id, name }`，无凭证）；旧端忽略、目标端缺省按空处理，不新增协议版本或通道。
- 一次性清单自动完成检测覆盖 `plugin-setup`、`plugin-manual`、`market-source`、`skill-manual`、
  `provider-key`、`provider-connection`（仅凭本轮 `providerConnectionCopied` 证据）、`provider-sign-in`（含内置 OAuth 与自定义供应商）、
  `mcp-token`（仅凭本轮 `mcpCredentialsCopied` 证据）、`builtin-key`、`im-channel`、`computer-use`、
  `android-automation`、`remote-desktop` 与 `ssh-host`（未验证条目需实时 `ready` 状态）。
- 新增一类设置：在对应 store 模块导出 `portableOverrideSettings(store, { omitKeys })`（默认值里没有的
  可选键用 `optionalKeys` 声明，否则全新电脑会丢弃；跨系统语义不同的组声明 `samePlatformOnly: true`），
  在 `setup-migration/settingsGroups.ts` 登记，并在全部 13 种语言补 `setupMigration.settingsGroups.<id>`。
  含绝对路径、硬件标识、本机生成的密钥或安全授权的键不得登记。

## 5. 多端

- SSH 远程工作区：不涉及。迁移的是 Desktop 本机配置，不读写工作区文件。
- 设备互联：新增只读通道并登记 allowlist 与超时；控制端本地 IPC 只对受信主窗口开放。
  开始引导的判定复用同一只读通道（后台优先级）：一次设备目录读取，加最多 3 台电脑各一次
  `caps` + `snapshot`，顺序执行、读到值得迁移的内容即停，不重试、不轮询。
- 手机：不提供入口。新电脑的设置在新电脑上完成；手机仍可远程打开那台电脑的设置页。

## 6. 尚未覆盖（需要单独决策或后续实现）

| 方向 | 现状 | 需要的决定 |
|---|---|---|
| 密钥复制的设备身份钉扎 | 校验码只由新电脑临时公钥派生，转发中转仍是信任根 | 是否复用插件授权的持久 Ed25519 设备身份做签名钉扎 |
| 本地导入插件包 | 列入清单 | 复用文件直传把原电脑的 `.cindy` 导出包带过来，仍走本机安装确认 |
| 插件内的业务偏好（插件 `/kv`） | 不迁移 | 按插件实例映射后迁移，需确认插件契约里 KV 不含凭证 |
| 原电脑离线 | 无法读取 | 是否在服务端保存加密快照 |
| 默认下发插件的退订记录 | 不迁移 | 退订只记在原电脑，新电脑仍会自动安装 |

## 7. 实现与回归

- 协议：`packages/device-link/src/setupSnapshot.ts`、`__tests__/setupSnapshot.test.ts`。
- Main：`apps/desktop/src/main/setup-migration/`（`snapshot.ts` 原电脑快照、`plan.ts` 计划、
  `apply.ts` 插件/技能/设置写入、`transfer.ts` 密钥与 SSH 请求（原电脑确认、加密）、
  `transferApply.ts` 新电脑写入、`transferPrompt.ts` 原电脑确认弹窗、`service.ts` 编排与状态、
  `register.ts` 接线、`rendererPrefsHost.ts` 界面偏好读取），测试在同目录 `__tests__/`。
  开始引导的判定在 `service.ts` 的 `firstRunGuide` 与 `isSetupSnapshotWorthMigrating`；
  「已显示」沿用状态文件的 `suggestionDismissed` 字段，旧版本点过「以后再说」的账号不会再自动出现。
  SSH：`remote-ssh/setupMigrationSsh.ts`（列主机、追加公钥、添加并测通）。
- 设置导出：`maker-host/override-settings-file.ts` 的 `portableOverrideSettings`，测试
  `maker-host/__tests__/portableOverrideSettings.test.ts`。
- Renderer：`features/setup-migration/`（迁移窗口、清单、「依次完成」底栏、主窗 host；
  `SetupMigrationHost.tsx` 识别本次运行中的登录并询问 Main 是否显示开始引导）、
  `components/settings/SetupMigrationSection.tsx`。
- 状态文件：`userData/owners/<账号>/setup-migration-state.json`（上次迁移的来源名称、时间与
  一次性清单，不含秘密）。

两台真实电脑的端到端迁移、Windows 实机与 Light/Dark 实际目检以 PR 记录为准；单元测试不替代这些验证。
