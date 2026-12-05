# Agent 与用户同权：工具能力不以「Agent 不该做」为由少给

> **读取时机**：新增或修改 Agent 管理用户自己的任务、定时任务、项目、伙伴的工具（`cindy_helper` /
> `cindy_scheduler` 等），或调整工具索引、工具的作用范围说明之前
> **适用路径**：`packages/lizi-mcps/src/xdt-helper/**`、`packages/lizi-mcps/src/scheduler/**`、
> `packages/lizi-mcps/src/{lizi_xdtHelper,cindy_scheduler}*`、
> `packages/lizi-mcps/src/__tests__/{lizi_xdtHelperMcpServer,cindy_schedulerMcpServer,schedulerDevices}.test.ts`、
> `apps/desktop/src/main/mcp-integrations/{taskDigest,taskDigestHost,sessionHandoffRemote,schedulerDevices}.ts`、
> `apps/desktop/src/main/maker-ipc/{taskActionAuthorization,taskActionHost,sessionHandoffIpc,sendToSessionExecutionConfig,remoteSessionCreation,botTaskCreation}.ts`

2026-10-14 裁决。用户本人能对自己的任务、定时任务、项目、伙伴做的操作，Agent 也要有对应工具，
包括操作用户另一台电脑上的数据。

## 规则

- **能力全面放开**：用户在桌面、手机或远程控制里能做的，Agent 工具也能做。不再因为
  「这件事不该让 Agent 做」而不提供工具，或只提供本机版本。
- **限制放在别的维度**：能不能执行由任务的权限档决定——bypass 完全不限制；自动审核（Auto）
  主要依赖 AI 审阅。不在工具层另加一道「Agent 专用」的收窄。
- **不在放开范围内**：群成员、共享任务访客等「不是用户本人」的身份，沿用各自规则里的既有边界
  （见 [`shared-task-mode.md`](shared-task-mode.md)、[`bot-group-chat.md`](bot-group-chat.md)、
  [`cindy-bots-runtime.md`](cindy-bots-runtime.md)）。
- **插件任务**：插件创建的任务及 Worker 按普通任务权限使用工具；创建来源不改变 Agent 的工具权限，
  插件消息标签不额外设限。原本要求用户当场输入的操作仍按通用规则判断。插件直接调用的 `cindy.tasks` 仍限自己的任务。
- **第一时间能发现**：Agent 在工具索引的第一步（类目总览）就要看到每类工具的用途和作用范围
  （本机 / 可跨电脑）。工具说明写清作用范围，不用「所有」「全部」这类看不出边界的说法。
  只查了本机时，结果要自带「仅本机」，不能让 Agent 把「本机没有」读成「哪台电脑都没有」。

## 新建任务的项目归属（2026-10-30）

桌面、手机与 AI 从执行电脑的已有项目选择归属。开任务和首次发送消息只能更新已登记项目的使用时间。群聊和伙伴按同一约定派发项目工作，见群聊规则 §7.5。创建伙伴会在伙伴初始化阶段准备它的伙伴项目。


2026-11-11：`device` 指向另一台电脑时，项目、目录及默认模型在目标电脑解析；不继承来源电脑的项目路径。用 `list_projects(device)` 选目标项目；未选项目时仅按目标 `working_dir` 匹配已有项目，否则不绑项目。下述来源继承规则适用于本机创建。

Agent 新建普通独立任务（`send_to_session` create；伙伴专用的 `start_session_task` 已于 2026-11-08 移除）省略
`project_path` 时继承来源任务的项目。来源不绑项目时（伙伴的对话都属于这一类），
`working_dir` 落在某个已登记、可见且目录存在的项目里，就归到最近的那个项目，否则新任务
也不绑项目（2026-11-10：此前一律不绑项目，伙伴在项目仓库里开出的任务全部落在项目外）。
这一步只匹配已有项目，已移除或目录不存在的项目跳过并继续向上找；回执的 `project_note`
说明归属由执行目录决定或任务未绑项目，以及下次怎样指定。
显式传路径则选择当前电脑已登记、可见且目录存在的项目，传 `null` 则明确创建不绑项目的任务。
可用 `get_current_session_id.project_path` 自省归属，用 `list_projects` 选择其他项目。
自省实时读取任务归属，与侧栏分组一致；执行目录不会变成新项目，也不自动登记或恢复项目。
无法确定来源归属或项目无效时，在创建任务、worktree 和发送首条消息之前拒绝。
新增或恢复项目由 `create_project` 显式完成；不能用执行目录隐式登记或恢复项目。

`working_dir` 独立表示执行目录，缺省为所选或继承的项目；不绑项目时分配独立托管目录。
不绑项目也可以显式指定执行目录；此时使用 `use_worktree` 必须指定 Git 仓库目录。
仓库子目录、临时目录、worktree
都不改变已指定或继承的项目归属；复制、续跑保留归属，桌面、手机、搜索按同一归属分组，
灵动岛与菜单栏卡片也按该归属显示项目名（含远程任务）。
自动化在本机从任务创建、并指定执行目录时，保存来源项目。每次新建运行会话或由独立脚本派生任务时，只匹配执行电脑当前已有项目；绑定既有任务的自动化沿用目标任务归属。
旧任务缺少显式归属时继续使用原目录规则，不自动清理用户已有项目。

## 仓库自动任务导入（2026-11-01）

从 `.cindy/automations/schedules.json` 发现的新配置或变更先展示，用户确认当前文件内容后才应用。
启动扫描、手动重新加载均遵守这个边界；文件缺失或损坏不自动删除已保存的自动任务。
界面主动保存只应用正在编辑的一条，不顺带导入其他配置；Agent 通过定时任务工具创建、修改
仍沿用现有权限流程，不因这项导入确认增加限制。已保存的自动任务继续按保存内容运行，
不因升级要求重新确认。仓库文件不构成后续任意修改的持续授权。
导入发现与确认只在主窗口提供，副窗口与独立侧栏不重复发起。多个待导入项目共用一条提示，
取消或失败后保留入口并轮到下一个项目，避免占满全局通知队列。

## 跨电脑的统一口径

- 数据保存在各自的电脑上。跨电脑一律走用户远程控制的同一条通道与授权：同一账号、对方在线、
  双方都开启了远程控制；被撤销授权的设备不可用。
- 默认仍是本机，跨电脑要显式指定（`device` 参数，或 `deviceId::` 前缀的 id）。
- 跨电脑的写操作（改动另一台电脑上的定时任务、给另一台电脑上的任务发消息）交给当前任务的
  权限档：Full Access 不拦，Auto 走统一审阅，Ask 由用户确认。它们不走第一方工具的静默放行——
  改定时任务能改写并触发那台电脑上的命令，不能让本机一次被注入的调用悄悄越到别的电脑。
  本机操作与跨电脑读取保持原样。（伙伴自主轮的额外风险确认卡已于 2026-11-08 随伙伴专属权限门移除，
  见 [伙伴的来源与操作权限](teammate-authority.md)。）
- 查多台电脑时结果按电脑分组；离线、未开启、版本不支持、超时的电脑逐台写明原因，
  有电脑没查到时标 `partial`，不得据此断言「不存在」。
- 对方电脑版本较旧、不支持某项操作时明确说不支持，不静默失败，也不退回成别的行为。
- 写操作没有收到回执时如实说明「可能已生效」，由 Agent 先查再决定是否重试；工具不自动重发。
- 跨电脑请求会像用户打开远程控制一样与目标电脑建立连接。
- Agent 发到另一台电脑任务里的消息，按 [`message-source.md`](message-source.md) 标明来自哪个任务，
  界面标签与发给模型的说明一致。

## 现状台账

设置导航：需要用户操作 Cindy 内部设置时，使用 `get_settings_link` 返回的入口，
不只给菜单路径；链接绑定任务电脑，当前工具只生成本机任务电脑的目标。
页面取自真实设置页目录，具体项目可通过 `query` 搜索；不为未安装的服务编造入口。
手机及异机走已授权的远程画面，旧版本及无桌面 Host 明确不可用。
缺少或失效的插件授权先用 `connect_account` 直接提供原生连接按钮，只有宿主报告没有
支持的配置动作时才退回设置链接。通用导航不替代授权完成回执或自动恢复原任务。
协议与兼容边界见 [设置入口](../dev-rules/protocol-compatibility/settings-navigation.md)。


Cindy 应用更新（2026-11-11）：`list_tools({query:"更新 Cindy"})`（含中英文更新／升级说法）
可发现 `application.update`，详情列出当前任务实际可用的检查与安装操作。安装仍由本机宿主
确认并执行；没有安装工具时明确列为缺失，并提示在运行 Cindy 的电脑上使用设置中的
“检查更新”。步骤与不可用时的处理写在工具说明及回执，不再占用所有任务的 system prompt。

工具搜索按词匹配（2026-11-28）：`list_tools({query})` 把请求拆成词再比对能力的名称、别名、
工具名和说明，英文按词形归一，中文按目录里已有的词切分，词序和中英混写不影响结果；越少能力
带有的词权重越高，所以「任务」「session」这类人人都有的词压不过点名动作的那个词。没有手写
条目的已注册工具同样按工具名里的词被搜到。此前整句当作一个字符串比对，`archive session task`
与「归档任务 archive session」都只返回任务运行设置，主控据此告诉用户没有归档工具。归档／取消
归档、置顶／取消置顶、稍后处理收在 `tasks.organization`，条目写明默认本机、可跨电脑。

「跨电脑」一列写 Agent 工具的现状，不是用户界面的现状。改动对应能力时把这张表写回去。

| 对象     | 操作                                                       | 本机 | 跨电脑           |
| -------- | ---------------------------------------------------------- | ---- | ---------------- |
| Discord | 发现当前连接、白名单频道/thread、读取/搜索、发送/回复/表情、自己的消息编辑/撤回与附件发送（`cindy_discord`） | 有（普通主人任务用个人 bot；公开轮次仅当前 lane，伙伴仅触发 transport） | 工具在执行电脑使用其已配置连接；手机/同账号远控继续操作同一任务，不新增指定其它电脑或 SSH 文件读取 |
| 原生工具目录 | `get_session_tool_catalog` / `set_session_tool_catalog` 按需直转引擎 MCP／active tools；通过现有工具 registry 第一层搜索发现 | 有（Desktop 本机已有运行实例；Agent 与声明 control 的插件同入口，添加 MCP 限已批准 node 插件自带 HTTP/SSE；原生新方法不向访客／Review 开放，既有 MCP 读取不加新隔离规则） | 无；不启动远程运行时，不新增控制通道 |
| 供应商分享 | 列出自己分享的成员、暂停／恢复、读改成员模型范围（`list_provider_share_members`、`set_provider_share_member_status`、`get_provider_share_model_access`、`set_provider_share_model_access`）；名单沿原 owned 跳过用量与页面轮询，写入与界面共用处理器，暂停立即关停运行中任务，回执不等待全部实例关停 | 有（Agent 与声明 `settings` 的插件共用；受邀者无管理权） | 有（`device` 指定同账号已授权电脑，沿现有 `provider-group:remote` 管理通道；旧端缺轻读取回执时明确报错） |
| 应用默认模型 | `get_app_default_model` 读可选型号与当前默认值，`set_app_default_model` 保存普通任务默认值 | 有（Desktop，声明 `settings` 的插件使用当前账号默认值，已有任务及伙伴配置保持） | 在实际执行插件或任务的电脑调用 |
| 自定义路由 | `manage_custom_routes` 的 `list` 查看本机用户自建路由、用途说明与来源摘要，`setNote` 修改或清空某条路由的 `note`；不改来源与选法，增删路由仍只在设置页 | 有（仅本机任务；`setNote` 走任务实效性闸 `assertTaskActionCurrent()`，任务已失效时拒绝，分享或绑定任务不越权改写） | 无（远端任务或远程调用返回 `CAPABILITY_NOT_AVAILABLE`；在路由所在电脑的本机任务操作） |
| 模型目录 | `list_model_providers` 先返回全部供应商的摘要（准确 ID、连接与启停状态、顺序、各引擎与媒体类别的型号数量），传 `providerId` 再读取该供应商的型号，可按引擎、名称筛选并分页；单次结果有体积上限，不再一次返回设置页的整份目录（2026-11-28，此前一次 320 KB）。`configure_model_provider` 的 `rediscover`：内置供应商复用设置页真实刷新，等待发现完成后返回该供应商的摘要与型号首页。插件代码调用时保持原有的完整目录结构 | 有（2026-11-10；Claude 订阅通过内置 CLI 的 SDK 发现） | 在执行电脑的任务中调用；同账号远控 UI 复用原有刷新 IPC |
| 模型供应商 | `configure_model_connection`：查询预设、读取／添加／编辑／删除 API 与免密本机连接、安全填写或更换密钥、发现与设置型号、验证连接 | 有（2026-11-07；复用设置页事务，保存、目录获取与推理验证分别报告） | 在执行电脑的任务中调用；手机及同账号电脑沿原有加密代输入卡填写密钥，不支持指定另一台电脑或 SSH |
| 媒体模型 | `configure_model_connection` 声明 mode/modalities 与 imageApi/videoApi，读取时保留这些字段；`manage_media_guide` 按需 get、validate、save 自定义调用说明；`media` prepare/request/poll 使用指定连接 | 有（未发布；沿用任务权限，各连接保留自己的 API 声明和凭证，图片／视频各按其来源读取显示开关；保存或校验不等于真实出片，错误原因与后备由 Agent 判断） | 在媒体连接所在电脑的本机任务执行；不新增跨电脑 Guide 同步或 SSH 管理 |
| 订阅账号 | `configure_model_provider` 的 `subscriptionAccounts`：查看、官方 CLI 登录、暂停、限额、权重与调度策略；2026-11-13 起另含登录为单独供应商（`create`）或加入指定供应商（`add`）、移动／拿出（`place`）、整体并入（`merge`）、删除新建的订阅供应商（`remove-provider`），与设置页共用校验和执行服务 | 有（Claude / Codex；任意同类供应商，每个供应商只用自己的账号；2026-11-16 起所有账号均可移除／移动，读取包含上游已知的 planTier / planType；2026-11-23 起含声明了账号的插件引擎，`add`/`login` 用 `methodId` 选浏览器登录方式，需填 Key 的方式只在设置页由主人填写，没有 `create`） | 工具按目标电脑的本机任务执行；同账号远控 UI 复用管理 IPC，执行电脑版本过旧时拒绝新操作 |
| 供应商状态与用量 | `get_provider_usage_history` 原样读取已记录用量与 coverageStart；`get_provider_group` 读取既有组视图、成员/设备显示信息、运行状态与已知 quota，未知不当零，不做宿主聚合 | 有（Agent 与声明 usage 的插件共用原处理器；仅 settings 不授权，未声明 usage 的旧插件权限不变，manifest 新增 usage 走整体安装确认，已有该组批准可调用新增组内读取、不补批；不开放原账号身份/目录/指纹） | 有（device 指定同账号已授权电脑，复用原 manage-share/usage-history 与 manage-group/get；旧端不支持时明确报错） |
| 按任务读取额度 | `get_session_quota` 按当前用户任务的实际执行来源读取已有额度；插件沿用 `usage` 组 | 有（只返回额度和来源类别） | 本机、同账号已授权电脑、允许查看额度的分享连接；无明确归属时返回不可用 |
| 脚本读取供应商状态 | 只跑脚本的 `settings.read` 允许分享成员名单及模型范围；`usage.read` 允许 get_subscription_usage、已记录用量和组状态；现有 broker 直接调用相同处理器，不启动模型、不开放写操作或原始账号视图 | 有（未授予时拒绝；保留原完整性及套餐字段，组名称沿原投影去身份，不返回邮箱/目录/内部指纹/凭证） | 成员、用量、组状态与订阅用量（`device`）均沿同账号已授权电脑管理；订阅用量由目标电脑直接生成脱敏白名单投影。未装配服务的 Host 或旧端明确不支持，不降级执行 |
| 订阅用量 | `get_subscription_usage`（`usage` 分类；搜索「用量／额度」可发现）：逐账号只读标识、套餐、额度窗口与观测时间；插件通过独立 `agent.hostTools:['usage']` 声明调用同一入口 | 有（本机 Claude / Codex，不返回邮箱、凭证、目录或内部身份指纹） | 有（2026-11-28：`device` 指定同账号已授权电脑，经既有 `maker:subscription-accounts` 的只读 `action:'usage'` 在目标电脑生成已脱敏投影；不汇总分享供应商，旧端或未接入的 Node Host 明确报 `REMOTE_UNSUPPORTED`） |
| 任务     | 列出、搜索、读聊天记录、发现电脑；技术消息通过 `get_chat_history.roles` 显式选择，插件 `history` 组共用分页与存储结果限制（作者示例见随包 `plugin-history-and-http.md`） | 有 | 有 |
| 工具执行过程 | 插件 `subscribe.topics:['tool-execution']` 异步旁听实际 AgentEvent 的工具输入、结果、错误与子任务更新；无订阅不投影，原 message/activity 主题保持 | 有（整体安装授予，原有有界缓冲与 seq/dropped；未进入共享流的引擎原生中间帧不承诺） | 仅执行 Host 实际收到的事件，不主动订阅另一台电脑 |
| 任务与伙伴 | `list_sessions` 返回隐藏状态；`list_teammates` 分页枚举含隐藏、暂停、归档的伙伴，传 `teammate_id` 分页读取已保存的任务关系（默认100、最多1000） | 有（history 组，普通任务与插件共用） | 有（同账号历史查询；旧端不支持时明确返回未覆盖） |
| 任务附件 | `read_session_attachment` 只读已有宿主授权的 Cindy 媒体与 grant / deposit / handoff 引用，分块字节与 SHA-256；历史 JSON 文件路径不构成授权，返回 `UNSUPPORTED_CAPABILITY`，不返回宿主路径 | 有（history 组，受上述限制） | 暂不支持，返回 `UNSUPPORTED_CAPABILITY` |
| 任务包 | `export_session` 原生 `.cshare` 导出、`import_session` 原生任务包导入；插件按安装授权调用，Agent 运行时遵循自身权限流程；Agent 导出存到用户在「设置 → 存储空间」用原生选择器设定的导出位置（宿主命名、不覆盖同名文件、导出到私有临时目录后再落盘；位置失效返回 `EXPORT_DIRECTORY_UNAVAILABLE`，不改弹窗），未设定时由用户在原生保存对话框中选择位置，再返回最终路径，不接受 `output_path`。导入用本机路径，插件用本实例 handoff；加密或需要目录时交原生向导，`awaiting_user` 不算导入完成 | 有（history / control 组；复用原生服务，默认不覆盖） | 暂不支持；沿用已有跨电脑迁移链 |
| 任务     | 获取可直接引用的任务链接（列表、搜索、聊天记录、摘要与 `send_to_session` 回执返回 `sessionUrl`） | 有 | 有（链接携带所属电脑；旧远端查询结果由调用端补齐） |
| 任务     | 读摘要（状态、最后的要求与回答、模型路线与供应电脑 `provider_device_id`/脱敏设备名、最近路由切换归因 `last_route_change`、`runtime_generation`、PR、排队数与队列暂停态）     | 有   | 有（2026-10-17；2026-11-28 补充 `provider_device_id`、`source_kind`、`provider_device_name`（分享来源固定 `null`）、`last_route_change`、`runtime_generation`（均复用既有 `local-db:sessions:get`）与 `queued_count`／`queue_paused`（复用既有 `maker:input:get-projection` 的轻量摘要响应；旧端可返回完整投影）；共享任务不暴露宿主来源、切换历史与队列暂停态） |
| GitHub | 查询明确 PR 的 CI、评审和变化，按 PR 查找任务，明确关联、移除、恢复、固定与排序 | 有（桌面与手机关联管理） | Agent 与获整包批准的 `github` 插件共用 helper，支持同账号跨电脑。脚本 `github.read` 提供原有 PR 读取 |
| 机器     | 看账号下的电脑与 SSH 主机及实时资源（`list_machines`，[规则](cindy-machines.md)） | 有（含 SSH 普通任务） | 有（2026-11-02） |
| 终端与后台进程 | `terminal_start/list/read/write/resize/stop/forget`，复用界面 PTY 与宿主作业注册表，当前调用方归属及独立游标 | 有（仅执行电脑本机；SSH 工作区明确拒绝本机代跑） | 尚无独立指定另一台电脑的参数；重连执行电脑后可续读同一作业 |
| 授权目录文件操作 | `file_request`，复用文件浏览器与 FsSlot；普通任务使用真实工作目录，插件使用亲选引用 | 有（仅执行电脑本机；SSH 目录不在控制端代操作） | 原生选择器授权插件目录；手机、远程页与 Node Host 当前不能建立新引用，watcher 以执行宿主实际装配为准 |
| 宿主服务发现 | `host_services`，Agent 与插件共用当前 provider 目录；插件另有本实例的声明与批准事实 | 有（discovery 组；只读，不管理其他插件） | 仅查询执行宿主本机；未接入或已关闭的服务明确不可用，不代查其他电脑 |
| 宿主只读诊断 | `get_plugin_runtime_status`（插件启停/批准、页面态、Node worker、执行引擎进程数、`harnessSpawnBlocked` 启动闸与主日志路径）与 `read_host_logs`（脱敏后的 `main-<date>.log` 尾部，最多 200 条 / 32KB，绝不读取 `sessions/**` 或 `*cc-debug.raw.log`） | 有（`cindy` 类目；仅 Agent 可用，不对插件开放） | 有（`device` 指定同账号已授权在线电脑，经既有 `maker:session:handoff` 的 `hostDiagnosticsVersion: 1` 协商；旧端报 `REMOTE_UNSUPPORTED`） |
| 手机诊断日志 | `request_phone_diagnostic_logs` 请求手机交出脱敏诊断日志（2026-12-05）：目标只限声明 `phone-diagnostics-v1`、发来当前消息且正在查看本任务的同账号手机，共享任务访客与受限控制端拒绝；手机卡片由用户开启记录（可选 24 小时自动关闭），每次点「上传」才发送，可拒绝；只读用户选定时间段内已落盘、经脱敏的完整 Debug 记录；作为普通消息附件在下一轮到达，不进日志后台（出口条件见[日志上报 §6](../dev-rules/log-upload-and-redaction.md#6-mobile-手动诊断日志)）；拒绝、掉线或旧版本不发送，工具立即返回、不等待上传 | 有（仅当前任务；`control` 类目，本机任务直接列出；插件调用返回 `UNSUPPORTED_CAPABILITY`） | 无指定其他电脑或任务的参数：目标固定为控制当前任务的手机；远程宿主任务的工具目录不列出 |
| 任务     | 给既有任务发消息（隐藏群专线不是群聊收件地址，返回不支持且说明未送达） | 有（普通任务可用 `silent: true` 静默投递，共享任务不支持） | 有（接收电脑执行同一可见性判定；普通任务静默投递要求 `silentDelivery: 1`，旧端不发送） |
| 任务     | 当前轮次静默／恢复提醒（`silence_current_turn` / `notify_current_turn`，同步当前自动化运行的静默状态） | 有 | 无（仅本机当前轮次） |
| 项目     | 读取与切换项目消息免打扰（`get_project_info` 返回 `notifications_muted`；`update_project_info` 使用 `field=notificationsMuted` 和布尔值） | 有（沿用项目资料权限） | 有（同账号目标电脑，要求 `settingsVersion >= 9`；旧端不返回状态，拒绝写入，不回落到本机） |
| 任务     | 新建任务（继承项目、选择已有项目或不绑项目；来源不绑项目时按执行目录所在的已登记可见项目归属，2026-11-10） | 有 | 有（2026-11-11，`device` 指定任务电脑；项目与默认模型在目标解析，不继承本机路径）               |
| 任务     | 新建任务时选择 Agent 所在电脑（`send_to_session` create 的 `provider_device_id`（兼容 `agent_device_id`），取 `list_available_models` 的 `locations[]`；只换 Agent 用的远程或分享供应商，任务与文件仍在 `device` 指定的电脑） | 有 | 有（2026-11-07；SSH 任务不支持；那台没有所需模型或连不上返回 `PROVIDER_ROUTE_UNAVAILABLE`，不自动换电脑） |
| 任务 | 新建普通任务时选择供应商连接、模型组或插件引擎（`send_to_session` create 的可选 `provider_id`、`model_group` 与 `agent_kind="acp"`；内置引擎取 `list_available_models` 对应模型的 `providers[].provider_id`，模型组取目标电脑的 `custom_routes[].id` 或 `merged_provider_routes[].id`，插件引擎取 `plugin_engines[].provider_id`） | 有。指定连接、模型组或插件引擎从首轮生效并持续托管；省略且未覆盖路线时自动继承来源任务的本机模型组。连接、模型组或插件引擎不可用、模型关闭／不在目录、或显式 `effort` 不支持时在创建任务与 worktree 前拒绝（`PROVIDER_ROUTE_UNAVAILABLE` / `INVALID_ARGS`） | 内置引擎的 `provider_id` 仅支持本机新建（跨电脑／远程供应商／SSH 返回 `INVALID_ARGS`）；`model_group` 支持本机与跨电脑新建（`device`，经 `ordinaryCreateModelGroup: 1` 协商，目标电脑按自己的自定义路由／合并路由解析；旧端不支持时不创建任务）；插件引擎（`agent_kind="acp"` + `provider_id="acp-plugin:..."`）支持本机、远程／分享供应商（`provider_device_id`）与跨电脑新建（`device`，经 `ordinaryCreatePluginEngine: 1` 协商，旧端或 Node Host 返回不支持；SSH 不支持） |
| 应用默认模型 | 查询与设置本机新建任务的应用默认模型（`get_app_default_model` / `set_app_default_model`，支持本机自定义路由 `model-group:<routeId>` 及本机／远程／分享的内置模型与 ACP 插件引擎、思考档位与支持的 Fast；写穿现有草稿真相源并保留底层本机内置回退，不影响既有任务、伙伴单独配置或全局伙伴默认链） | 有（2026-12-01；无参 `get_app_default_model` 仅查本机并返回 `provider_device_id="local"`、`locations[]` 与本机自定义路由，传 `provider_device_id`（兼容 `agent_device_id`）按需查询目标远程电脑或分享的内置模型与 ACP 插件引擎；自定义路由省略 `effort`、ACP 拒绝 Fast；离线、停用、未授权、并发冲突或账号变化均拒绝写穿） | 模型来源可指向同账号其他在线电脑或已授权分享；写操作始终作用于当前电脑的应用默认设置，不代改另一台电脑的应用默认 |
| 任务     | 归档 / 取消归档                                             | 有   | 有（2026-10-16） |
| 任务     | 置顶 / 取消置顶（`pin_sessions` / `unpin_sessions`）；列表和摘要查回 `pinned` | 有（保留已有置顶顺序） | 有（每批限一台电脑，沿用任务权限及远控授权） |
| 任务     | 稍后处理（指定时间 / 无限期）与提前取回，与收件箱同一字段和唤回规则（`snooze_sessions`，与归档同在 control 类） | 有（2026-11-22） | 有（2026-11-22，既有 patch-meta，按顺序写，结果不明不重发） |
| 任务     | `delete_session` 删除明确任务（不能删除当前调用任务），复用宿主生命周期清理 | 有（整体安装授予的 control 声明） | 有（既有 patch-meta，结果不明不重发） |
| 自动归档 | 设置 → 存储空间中的闲置自动归档开关、保留天数、预览与恢复默认；`tasks.auto-archive` 仍通过 `task-management` 配置分类复用 `get_app_settings` / `update_app_settings` / `reset_app_settings` | 有（当前账号本机） | 无（设置本身为本机范围，远程仍使用现有归档与恢复） |
| 共享任务 | 为当前原任务生成原生邀请、查询共享状态（`create_shared_task_invitation` / `get_shared_task_state`） | 有（房主；沿用任务权限，Plan 只读；插件返回 `UNSUPPORTED_CAPABILITY`） | 手机或同账号其他电脑控制当前任务时在任务宿主执行；不支持指定其他任务 |
| 跟进收到的共享任务 | 在自己的任务里用复制的链接读取运行状态，查看最近或更早的记录（`get_shared_task_progress`） | 有（使用当前账号的单任务访客权限） | 从手机或另一台电脑发起时，由运行该任务的 Desktop 使用其已有共享连接读取。退出或撤权后，后续查询显示访问失败。 |
| 给收到的共享任务发消息 | `send_to_session` 的 `target_session_id` 传完整复制任务链接或共享引用；仅发送显式 `message`，保留原任务执行配置 | 有（当前账号已加入的访客权限；需原 Host 支持可靠输入回执） | 复用官方共享任务连接，不转成房主设备的同账号远控。返回 `delivery_id`；带原 ID 再调用只对账，结果不明不重发。 |
| 任务     | 改名、移动、标签 | 有（插件以 `control` 调用 `rename_sessions` / `move_session` 并显式指定本机目标，当前任务改名工具返回 `UNSUPPORTED_CAPABILITY`。标签读取用 `history`、写入用 `control`，按任务操作须传 `session_ids`，沿用 Agent 的伙伴任务过滤） | 无 |
| 任务     | 给当前任务新建 Cindy 托管 worktree（默认最新远端默认分支，拉取失败时返回 `base_fetched: false` 与提示；可指定基线分支 `base_ref`，点名远端分支时先拉取这一条分支；绑定当前任务，随归档回收；不搬任务、不重启） | 有（`create_task_worktree`，2026-10-31；基线分支 2026-11-10；拉取失败提示 2026-11-21；远端基线先拉取 2026-11-28；插件返回 `UNSUPPORTED_CAPABILITY`） | 无 |
| 任务     | 新建任务时为它建独立 worktree 并指定基线（`send_to_session` create 的 `use_worktree` + `base_ref`，写法与 `create_task_worktree` 相同；省略时跟随来源任务所在 worktree 的分支，否则为远端默认分支）。回执返回实际基线 `worktree_base_ref`，远端基线没能拉取时带 `worktree_base_fetched: false` 与提示 | 有（2026-11-28；基线解析不了返回 `WORKTREE_UNAVAILABLE`，没开 `use_worktree` 返回 `INVALID_ARGS`，都不创建任务、不回退默认分支） | 有（2026-11-28，基线在任务所在电脑解析与拉取；经 `ordinaryCreateBaseRef: 1` 协商，目标电脑版本不支持时返回 `REMOTE_UNSUPPORTED`、不创建任务） |
| 任务     | 新建任务后核对模型由哪台电脑提供（`send_to_session` create 回执的 `provider_device_id`，`local` 为任务所在电脑自己；是另一台电脑时 `provider_note` 说明是继承来源任务还是调用方点名） | 有（2026-11-28；SSH 任务不适用，不返回） | 有（2026-11-28；目标电脑版本较旧不回报时不返回该字段，`provider_note` 说明位置未知，不当作目标电脑自己的供应商） |
| 任务     | 看输入队列；编辑 / 撤回 / 调序 / 插话待发消息；挂 / 解队列停点（`hold_session_queued_message` / `release_session_queue_hold`，2026-11-18，解除仅限自身队列）；任务调用方沿原消息归属，声明 control 的插件可查看、撤回、调序、插话所有来源，编辑范围与任务界面一致，消费中与已消费项不可撤回 | 有（共用唯一队列；插件编辑标明实际插件来源，不沿用原文授权） | 有（2026-11-28：`deviceId::sessionId`，经 `maker:session:handoff` 的 `sessionControlVersion: 1`；按服务端认证的 `deviceId::callerSessionId` 或插件身份核验归属，`update` 重新签发并绑定跨电脑行动回执，结果不明报 `REMOTE_RESULT_UNKNOWN` 不重发） |
| 任务运行 | `control_session` 暂停 / 恢复 / 重试 / 压缩，Agent 与插件共用执行暂停锁、错误恢复与原生压缩事务；送达未知不自动重放 | 有（执行电脑本机；Claude 原 `/compact` 队列、Codex/Pi 原生手动压缩；不打断在途模型和工具） | 有（2026-11-28：`deviceId::sessionId`，经 `maker:session:handoff` 的 `sessionControlVersion: 1`；`compact` 沿用 11 分钟超时预算；结果不明报 `REMOTE_RESULT_UNKNOWN` 不重发，旧端或未接入 Node Host 报 `REMOTE_UNSUPPORTED`） |
| 任务     | 模型组（`model_group`）、模型、供应电脑（`provider_device_id`／兼容 `agent_device_id`）、推理强度、Fast、插话（`steer_session`）、优雅停止（`stop_session_turn`）、运行探针与路由切换归因（`get_session_runtime` / `set_session_runtime`） | 有（2026-11-28：`get_session_runtime` 暴露 `provider_device_id`、脱敏 `route_source` 与 `last_route_change`；2026-12-04 起 `set_session_runtime(model_group)` 按自定义路由选路并持续托管，`route_source.model_group` 回读绑定的路由；`set_session_runtime` 支持单换供应电脑或联合切换，接受后撤销陈旧额度等待） | 有（2026-11-28：`deviceId::sessionId`，经 `maker:session:handoff` 的 `sessionControlVersion: 1` 直调目标电脑 `sessionControlService`，保留 `expected_generation` CAS、原子补丁、`provider_device_id` 供应电脑切换、脱敏来源/切换归因回读、`steer` 行动回执与优雅停止语义；2026-12-04 起经 `sessionControlModelGroup: 1` 支持 `model_group` 跨电脑切换与 `route_source.model_group` 回读，旧端明确报不支持，绝不静默降级为 UI 通道） |
| 飞书本机 CLI | `feishu-local-cli`：`status` 非秘密投影、`read_cells`、`set_cell_image`、`clear_cells`、`connect`；写入用覆盖目标的整行 `expected_row_hash`、dry-run token 与按 scope 回读校验；解析 / 空矩阵 / 截断失败不冒充可验证行；工具描述和回执写清错误码，不扩大 system prompt | 有（一等公民 Host tool；能力索引第一步可发现；凭证按账号隔离，token 由 Host 保管，不扫描 PATH） | 第一版无；非本机 `device_id` 明确返回 `TARGET_DEVICE_UNAVAILABLE`，不静默假装远端执行 |
 fork/cindy/fierce-noether
| 任务     | `fork_session` 按指定消息分叉；`rewind_session` 恢复指定 user 消息前的历史与检查点 | 有（整体安装授予的 control 声明；共用界面入口的屏障、锁与清理） | 有（既有 fork / rewind 通道，不自动重试） |
| 任务     | `set_session_runtime` 只改推理强度或 Fast：任务正在运行时登记到这一轮结束后生效（`deferred` / `next_turn`），不打断当前一轮；Agent 在另一台电脑运行的任务同样如此（2026-11-28，此前这类任务运行中一律报 `CONFLICT`），取值在登记时按那台电脑的目录核对，不支持的档位当场拒绝。`CONFLICT` 的说明区分「generation 已变化」与「任务已归档或已有等待下一条消息的选择」 | 有 | 有（随 `set_session_runtime` 的 `deviceId::sessionId` 入口） |
| 任务     | `get_session_runtime` 读权限档；`set_session_runtime(permission_mode)` 复用界面权限提交与回滚 | 有（整体安装授予的 control 声明；持有 admission 的任务修改自身权限含混合请求，在所有写入前返回 `UNSUPPORTED_CAPABILITY`，其余原判定保持） | 有（2026-11-28：`deviceId::sessionId`，沿用调用方任务权限档与 `commitSessionPermissionMode` 提交回滚，修改自身权限仍在本机路径拦截） |
| 任务     | 代用户确认权限或回答提问   | 无   | 无               |
| 协同 / Worker | 单个 / 批量创建、指定已有目录、查询实际目录与自有 worktree | 有 | 有（运行设备；新建 worktree 仅本机） |
| 协同 / Worker | Lead 使用远程供应商时派发跨设备 Worker；独立选择工作电脑与模型电脑 | 有 | 有（`execution_device_id` + `agent_device_id`；目录查询支持同一工作电脑范围） |
| 协同 / Worker | 为 Worker 新建 worktree、指定源分支、归档时回收 | 有 | 无 |
| 协同 / Worker | 给已开始的本机 Worker 换模型组（`model_group`）、供应电脑（`provider_device_id`／兼容 `agent_device_id`）、引擎、模型、来源、推理强度与 Fast（Lead 用 `set_worker_runtime`，也可对 Worker 任务用 `set_session_runtime`；`create_worker` / `create_workers` 同样支持 `model_group`，取目标电脑 `list_available_models` 的 `custom_routes[].id` 或 `merged_provider_routes[].id`；仅调推理强度或 Fast 保留模型组持续托管；下一条 `send_to_worker` 时生效；已有待生效选择时省略 agent 与 `provider_device_id` 即修改那次选择；`get_session_runtime` 能看到用户在面板里登记的选择） | 有（2026-11-17：撞用量上限的休眠 Worker 派活时先落地新路线，不再先按旧路线唤醒；2026-11-28 支持 `provider_device_id` 切换供应电脑；2026-12-01 支持 `model_group` 透传与仅改推理强度/Fast 防误脱管；起不来时回执说明原因与下一步） | 有（2026-12-04 起 `create_worker` / `create_workers` 可为跨电脑 Worker 同时传 `execution_device_id + model_group`，由那台电脑按自身路由解析；已创建 Worker 的运行时控制仍不适用） |
| 协同 / Worker | 单个／批量创建默认跟随本机手动面板已提交路线，返回实际路线与回退原因 | 有（按当前账号本机 scope；旧逐 Agent 偏好不算选择） | 运行设备与 SSH 保持原策略；远程供应商路线可记忆 |
| 协同 / Worker | 其他仓库的新 worktree 默认使用主任务记住的源分支，失效回退当前分支 | 有（返回实际源分支与原因；显式参数优先） | 无 |
| 定时任务 | 列出、详情、运行记录、修改、暂停、恢复、删除、立即运行     | 有   | 有（V1 / V2 各自实时名册判断可用；仅加密连接不依赖 V1 在线状态） |
| 插件 | 市场更新单个已装实例，读改插件声明的设置，查询与切换插件自动化主机 | 有（cindy 网关，更新与安装各自独立） | 有（同账号已授权电脑，复用远程插件管理与原生确认，可按已关联的任务 ID 验收） |
| 定时任务 | 选择远程／分享供应商模型（运行位置、引擎、模型与速度）及清除覆盖恢复跟随；绑定任务或持续模式切回本机须保留完整引擎／模型选择 | 有   | 有（设置或清除模型选择均核验目标电脑的 `supportsScheduleAgentDeviceSelection`） |
| 定时任务 | 新建（可指定目标电脑）                                     | 有 | 有（2026-11-01；目标电脑须支持远程创建） |
| 定时任务 | `schedule_create/update` 设置 `manual`：关闭定时、仅 Webhook 事件触发或恢复原定时，Agent／脚本执行方式均适用 | 有（省略值保持创建默认／更新 partial 语义） | 有；更新时 `manual` 不与 `cronExpr`、`notify` 三者同时传，避免旧手机全量表单兼容逻辑清除未传设置，可单独修改 `manual` |
| 定时任务 | 安装检查脚本                                               | 有（绑定远程 Agent 时由本机辅助模型生成脚本） | 无 |
| 定时任务 | 保存已有前置检查命令（创建或更新时固化单脚本路径）             | 桌面与 Host 均支持 | 有（由执行电脑核对目录与命令） |
| 定时任务 | 查可选运行位置与模型；设每次新建任务的 Agent 运行位置（其他电脑 / 分享来的供应商） | 有（2026-10-22） | 无 |
| 定时任务 | 删除单条运行记录、标记已读                                 | 无   | 无               |
| 项目     | 列出、登记、改名、移除；工作目录列表 | 有（插件的项目操作用 `control`，工作目录列表用 `history`） | `list_projects` / `create_project` 接受 `device`，改名和移除在本机执行 |
| 项目     | 新建（自动目录／仓库导入）、读取与编辑名称／图标／多个目录 | 有（Desktop 与 Node Host 共用工具，声明 `control` 的插件按当前账号操作） | 有（目标 v6／v7；执行宿主须已有出站连接） |
| 项目     | 查询远程已有项目（`list_projects(device)`，复用目标项目目录与可见性） | 有（含声明 `control` 的插件） | 有（2026-11-11） |
| 项目     | 查询新项目存放位置（`list_projects.projects_root`，含来源） | 有（只读；修改该设置暂无 Agent 工具，按 #8259 维护者初审意见保留为缺口） | 无 |
| 外观     | 导入 `.cindy` 主题包并刷新列表；选择主题家族／明暗模式与回读 | 有（`appearance.themes` → `import_theme_package`，选择沿用 `preferences`；同 ID 更新，仅数据主题，额外外观插件仍走插件安装） | 无（在目标电脑的本机任务执行；手机可继续该任务） |
| 任务导入 | 扫描其他 AI 编程工具的任务、开始导入、查进度与结果（与设置 → 任务导入同一实现） | 有（2026-10-30） | 无 |
| 伙伴     | 发现伙伴（普通任务与伙伴任务均可用 `list_agents`，返回各伙伴主对话 `session_id`，另一台电脑上为 `deviceId::sessionId`），用 `send_to_session` 给它发消息；V1 的 `send_to_agent` / `check_agent_message` 已于 2026-11-08 移除 | 有   | 有               |
| 伙伴     | 自身关联项目：列出、添加与移除（原有文件工具按需读资料） | 有 | 无（远程设置界面可管理） |
| 伙伴     | 资料、能力（待办与 V1 后台任务已于 2026-11-08 移除；开任务见上面的 `send_to_session`） | 有 | 无 |
| 伙伴     | 项目规则、技能与自动化：伙伴项目的 `AGENTS.md`、`.agents/skills`、`.cindy/automations/schedules.json`（原有文件工具与 `schedule_*`；伙伴项目的自动化免导入确认） | 有（2026-11-08） | 无（随云端伙伴迁到新主力电脑） |
| 伙伴     | [工作区迁移](../teammate-workspace-migration.md)（`teammate_workspace_migration`）；新建伙伴的默认工作区目录在桌面「设置 → 存储 → 伙伴工作区」配置 | 有（2026-11-25；`preview` / `status` 只读，`request` / `cancel` 沿当前任务权限档和写操作门禁，仅在执行电脑上登记或取消） | 无（SSH／远程工作区调用方不可用，不新增跨设备迁移协议） |
| 伙伴     | 显式重新接受已保存模型，恢复旧版遗留的自动模型记录 | 有（`update_teammate_profile` 显式提交完整 `modelChain`，即使值未变） | 无（远程设置 IPC 可按版本接受，不等于跨电脑 Agent 工具） |
| 伙伴     | 发现与选择 Codex Apps 连接器（继承默认保留，显式 MCP 白名单可收窄） | 有（能力工具） | 无（SSH Codex 不提供） |
| 工具     | 添加自定义 MCP 服务器（远程 HTTP/SSE；`request_mcp_setup` 在本任务打开同一设置表单，凭证由主人在表单填写）；伙伴随后用能力工具加入，原任务下一轮生效（2026-11-01） | 有（本机桌面任务） | 无（主人到受信电脑的设置 → 工具 → 外部工具添加） |
| 伙伴     | 按已证实归属搜索跨渠道聊天、按最近活动列出旧任务           | 有   | 有（历史查询，两端需支持筛选参数） |
| 伙伴     | 查看自己的本机 IM 连接分配与状态                         | 有   | 无               |
| 伙伴     | 开关自己的记忆（`set_teammate_capability` kind=feature，与能力页同一份设置；系统技能已于 2026-11-08 随系统 Skill 机制移除） | 有（2026-11-01） | 无（远程设置界面可管理） |
| 伙伴     | 给自己添加消息平台连接（Telegram、飞书 / Lark、企业微信、钉钉、Discord、iMessage / BlueBubbles；`connect_account` kind=host、id=`im-<渠道>` 发授权卡，主人在可信电脑卡片上逐项填写凭证，与「消息平台」设置页同一添加实现；移除仍在设置页） | 有（2026-11-01） | 无 |
| 伙伴     | 查看与更换主力电脑                                         | 有   | 有（2026-10-17） |
| 伙伴     | 记忆整理：项目自动化 `teammate-memory-review`（每晚；暂停、恢复、修改、立即运行用普通 `schedule_*`） | 有（2026-11-08） | 有（同普通定时任务） |
| 社区插件贡献 | 当前安装快照准备、提交审核/当前进度、本人列表/详情/留存内容 | 有（2026-10-15） | 无 |
| SSH 主机 | 列出、查状态、执行命令、添加主机、重新读取 ~/.ssh/config（与设置页同一实现；只用 ssh-agent／私钥，密码登录先用 `ssh-copy-id` 经终端代输入装公钥） | 有（添加与重读 2026-10-29） | 无 |
| SSH 主机 | 编辑、删除、安装远端 Agent、Agent Proxy | 无 | 无 |

Worker 工具省略 working_dir 时保持继承 Lead 任务记录目录，不跟随之后 cd 进入的 worktree。
面板默认识别实际目录属于 UI 行为；Agent 通过显式 working_dir 共用已有 worktree，
通过 new_worktree 新建独立检出，二者按会话权限审批，并以返回的 working_dir 核对结果。

表里「无」的项是待补的缺口，不是有意的限制。其中「代用户确认权限或回答提问」
会让 Agent 改变约束自己的那一层，补之前需要单独的产品决定。

插件宿主工具入口（2026-11-10）：整体安装批准有效、已启用且 manifest 声明 `agent.hostTools` 时，插件以显式调用方经
`cindy.host.call` 使用上述同一工具与宿主服务，不绑定当前任务。`scheduler` 已覆盖新建、修改、
暂停、恢复、删除、立即运行和运行记录；`settings` 的应用分类读改复用设置页保存与生效路径，
不返回秘密值。工具的本机/跨电脑范围与 Host 业务约束不变；插件不另走逐次确认，真实 Agent 运行仍使用自身既有权限流程。
插件自己的设置界面不属于这些宿主工具。调用契约见
[插件宿主工具](../../apps/desktop/resources/system-skills/cindy-plugin-creator/references/plugin-host-tools.md)。

## 实现入口

- 工具索引与作用范围：`packages/lizi-mcps/src/lizi_xdtHelperMcpServer.ts`
  （`HELPER_CATEGORY_DESCRIPTIONS`）、`cindy_schedulerMcpServer.ts`
  （`SCHEDULER_CATEGORY_DESCRIPTIONS`）、`xdt-helper/capabilities.ts` 的 `self-management`。
- 定时任务的 Agent 运行位置：`packages/lizi-mcps/src/scheduler/listModels.ts`（与协同 Worker 的
  `list_available_models` 共用 host 实现；模型项的 `id` 对应 `model`，`providers[].id` 对应
  `providerId`）、`create.ts` / `update.ts` 的 `agentDeviceId`；执行见
  `apps/desktop/src/main/scheduler-host/runner.ts`（按那台电脑的已授权目录解析，不回落本机同名来源）。
- 自动化显式模型保存：桌面表单、Agent 工具、项目配置和跨电脑写入共用 Scheduler 保存前校验，
  按 `modelAgentDeviceId`（空字符串为自动化所在电脑）或绑定任务的实际电脑检查来源与模型。
  失败不写入调度数据库，不启动或切换任务；错误说明实际检查位置及模型位置参数。项目编辑器
  先写文件的路径在拒绝保存后尝试恢复原内容，但只有读回内容仍等于本次写入时才回滚；校验期间
  后来保存、删除或直接编辑的文件保持原样。此为乐观核对，不是跨进程文件事务。仅改名称、时间等无关
  字段不读取目录。旧的无 `modelAgentKind` 配置继续跟随任务；SSH 保留原生目录校验路径。
- 自动化运行历史保留各轮的实际状态。同一自动化后续执行成功时，历史中的授权失败可显示为已恢复；
  成功完成前置检查并跳过本轮，只能消除前置检查告警。打开任务内的诊断会带上运行 ID 和时间。
  自动化在原任务调用 `schedule_delete` 收尾时，回执可以包含最近一次授权失败的时间和后续成功状态；
  手工删除仍按原方式清理历史。权限检查的具体原因在执行电脑的宿主日志中。
- 跨电脑定时任务：`packages/lizi-mcps/src/scheduler/_devices.ts`、
  `apps/desktop/src/main/mcp-integrations/schedulerDevices.ts`。
- 跨电脑新建普通任务：`device` + `apps/desktop/src/main/maker-ipc/remoteSessionCreation.ts`，复用 `openSession` 与普通消息队列；不建立协同或自动回传关系。
- 跨电脑发消息：`apps/desktop/src/main/mcp-integrations/sessionHandoffRemote.ts`、
  `apps/desktop/src/main/maker-ipc/sessionHandoffIpc.ts`。
- 新建任务的 Agent 所在电脑：`packages/lizi-mcps/src/xdt-helper/send_to_session.ts` 的 `provider_device_id`（兼容 `agent_device_id`），
  host 侧解析见 `apps/desktop/src/main/maker-ipc/sendToSessionExecutionConfig.ts`
  （`resolveSendToSessionCreateRoute`）。创建回执里的实际位置由同一文件的 `providerLocationReceipt` 整形。
- 新建任务的 worktree 基线：`send_to_session.ts` 的 `base_ref` 与 `create_task_worktree.ts` 的 `base_ref` 同名同义，
  都落到 `apps/desktop/src/main/maker-ipc/handoffWorktree.ts` 的 `prepareHandoffWorktree`。入参判定见
  `apps/desktop/src/main/worktree/sourceRef.ts`（`checkWorktreeBaseRefArg`），远端分支的拉取见
  `apps/desktop/src/main/worktree/freshBase.ts`（`resolveExplicitSourceRef`）。本机、Desktop 接收端与 Node Host
  共用这一条路径；项目级的默认基线分支尚未提供，工作分支不是默认分支的项目需要每次显式传 `base_ref`。
- 新建任务的供应商连接与插件引擎由 `packages/lizi-mcps/src/xdt-helper/list_available_models.ts` 列出（内置 `providers` 与插件引擎 `plugin_engines`），
  `send_to_session.ts` 接收 `agent_kind`（含 `"acp"`）与 `provider_id`。`apps/desktop/src/main/mcp-integrations/mcp-providers.ts`
  在转发到其他电脑前检查该参数（内置 `provider_id` 仅限本机，插件引擎须为 `acp-plugin:…` 且不支持 `fast`），本机创建由 `resolveSendToSessionCreateRoute`、跨电脑创建由 `remoteSessionCreation.ts` 校验引擎、连接、模型与推理强度。
- 任务摘要（`get_task_digest`）：`packages/lizi-mcps/src/xdt-helper/get_task_digest.ts`（输出合同 ≤2KB）、
  `apps/desktop/src/main/mcp-integrations/taskDigest.ts` 与 `taskDigestHost.ts`（跨电脑只读，复用
  `local-db:sessions:get`、`maker:list-active`、历史消息与 PR 状态通道）。
  本机与跨电脑均排除带隐藏触发标记的协调／续跑输入，保留最新助手回复全文供工具按预算截短；
  长回复保留首尾片段，总预算进一步收紧时仍保留首尾，避免丢掉末尾结果或阻塞说明。
  不用内部回报替代用户要求，也不只取助手回复最后一行。`finished` 只表示所查任务本轮结束，
  不证明委派工作或用户目标完成；不参与输入放行判定，下一条消息仍按实时运行状态和队列派发。
- 「由这位伙伴开的」记录见 `apps/desktop/src/main/maker-ipc/botTaskCreation.ts`。V1 伙伴跟进（`botWorkbenchAccess.ts`）已移除。
- 协议与兼容见 [`../dev-rules/protocol-compatibility.md`](../dev-rules/protocol-compatibility.md)
  「Agent 跨电脑管理定时任务与发消息」。

伙伴或普通任务代用户转交工作时，正文就是 Agent 写的内容；本轮代表用户时转交直接带用户授权
（2026-11-08 取消发送端审核），接收任务按这段内容审核。
回到原话所在任务的消息、自主消息与自动化不带用户授权。接收任务沿用当前权限档，不增加交接确认；来源回执
不是新的执行权限档。本机和同账号跨电脑沿用同一规则，旧接收端仍收旧格式。
详见 [消息来源](message-source.md#跨任务委派代办轮的转交带授权正文是原文)。

### 模型速度

模型能力中的 `supportsUltrafastMode` 来自当前账号的 Codex 目录。桌面和手机的模型配置，以及
`set_session_runtime` / 新建任务 / Worker 工具，均使用同一速度值：`false` 为标准、`true` 为快速、
`"ultrafast"` 为超快。原有布尔值保持兼容；不得把超快归一成 `true`。

### 自主跟进行动授权（2026-10-19）

（2026-11-08 起 V2 不再适用：工作台、自主跟进与伙伴专属的行动风险确认已移除，伙伴与普通任务同一权限流程，
见 [伙伴的来源与操作权限](teammate-authority.md)；以下普通任务、定时任务与 Orca 的权限规则仍有效。）

任务读取与提醒保持原发现入口及可见范围。`cindy_helper` 的工作台、通用任务控制与
Session 委托写操作，以及 `cindy_orca` 的协作写操作，共用 Host 行动授权入口；
直接调用、渐进式调用与 CC / Codex / Pi 路由相同。工具描述明确角色不授予行动权限。
2026-10-20 修订：主人私聊输入及经 Chat Server 实时核验的群内主人请求，沿用普通任务原有权限流程，
不再额外弹行动确认卡；helper 与 Orca、直接与渐进调用保持一致。群专线必须通过
`authorizeGroupTool(sessionId, botId, 'owner-action')`，仅有 role 或持久来源不算主人输入；
访客身份核验暂不可用不得放行。2026-10-21 修订：普通任务中，用户已委托的定时工作沿用
当前任务的权限审核，不能在正常审核前一律拒绝。缺少可复用的实时权限决定时，Host 从活跃
Session 识别定时轮次，并对准确工具、目标和正文调用
`Session.reviewHostPermissionAction`：Full Access 放行，Auto 使用原任务已恢复的用户意图，
审核同时携带宿主确认的「定时触发已经发生」上下文，区分先前的设置阶段与当前续跑，
该事实不构成新授权。排队时应用模型设置不得改写绑定任务的权限档。
Ask 或审核要求确认时复用现有确认入口；Plan 不允许副作用。来源标签本身不提供授权。
审核到执行及延迟投递均保留账号、实例、权限／Plan 代次与输入边界校验，
不得借定时工作扩大原授权范围。
2026-10-29 修订：伙伴的来源记录与访问权限、操作风险分开。移除自主工具白名单与
例行任务的静默 `NEEDS_OWNER_REQUEST`；普通操作沿用任务权限，仅对自主代答授权、恢复暂停、调度命令、独立完全访问 Agent、授予常驻指令等明确风险显示可操作的一次性授权请求与等待状态。
确认、拒绝与取消共用桌面／手机原交互通道。见 [伙伴操作权限](teammate-authority.md)。
2026-10-22 修订：伙伴、转入消息与定时跟进的任务操作
统一沿用普通任务权限流程：Full Access 免审、Auto 使用原有自动审核、Ask 使用原有确认。
helper 任务写工具与 Orca 协作写工具均逐次进入该流程，不能借可信 server 静默跳过；Orca 只读查询保持免审。
Host 不因当前输入缺少主人标记再追加行动同意判定。只认运行中任务的实时权限，
不读数据库旧值；从 Host 接收调用并捕获快照起，权限切换、计划模式或实例变化使该调用
尚未执行及排队中的放行失效。该快照不是 Agent 审批回执：审批完成到进入 Host 之前的交接窗口
沿用普通任务既有语义，本次不增加跨 harness 审批凭证，也不承诺该窗口的原子撤销。
群成员、共享访客及账号归属检查保持原边界；插件任务按普通任务工具权限执行。
没有可核验的实时执行权限时，仍按原有主人输入或委托范围校验，不凭角色放行。
本人通过本机或同账号远控发送带引用的消息时，引用外亲自输入的正文仍是当前请求。
宿主按持久化正文校验引用位置并剔除引用内容，不因附带消息／任务引用就清空整条
`autoReviewUserText`；引用与自动事件本身不获得本人身份或执行授权。
实现与回归见 `maker-ipc/autoReviewUserIntent.ts`、`makerSendTransaction.test.ts` 和
`agent-input-coordinator.test.ts`。
已有委托的执行权不依赖自动观察规则的开关；仅凭普通 Orca Lead 的当前 team 回报只延续原 team 范围。
跨电脑任务互发要求双方支持
行动回执，旧端明确提示不支持；未增加观察数据权限。实机多端验收仍待完成。

2026-10-24 修订：每个独立 MCP 请求隔离启动共享传输时遗留的行动上下文，
再按绑定的当前调用方执行原有权限判定；进程内调用沿同一隔离边界。
普通任务获准后不继承旧调用的行动证据，也不因此强制排队。
当前调用的委托、权限撤销和延迟交付检查继续保留；不恢复过期授权，不自动重发。
实现见 `maker-ipc/taskActionAuthorization.ts`、`taskActionHost.ts` 与
`mcp-integrations/codexHttpBridge.ts`；回归见各自授权及 HTTP 桥接测试。

伙伴例行任务（2026-10-26；2026-11-08 起 V2 不再适用：例行任务引擎与 `routine_*` 工具已移除，伙伴的定时工作是项目自动化，模型、`persistentSession` 等沿用 `schedule_*`）：桌面与 `routine_save` 共用每条规则的 `modelOverride`，可选引擎、来源、型号、执行位置、推理强度与 Fast；null 恢复跟随伙伴，省略保留选择。执行记录返回独立 `sessionId`。内置跟进也可选模型，指令与触发条件仍由宿主维护；每天查待办已是普通例行任务，指令与触发条件可改（2026-10-31）。`sessionMode`（`persistent` 复用同一任务／`fresh` 每次触发新建任务）同样经桌面与 `routine_save` 设置，省略保留原值。跨电脑桌面设置通过 `routines.saveWithModel` 与 `routines.saveWithSessionMode` 能力声明协商；手机仍按现有合同不提供例行任务管理。

结果回传不做成工具（2026-11-09）：`notify_when_done` 与 `report_task_delivery` 已删除，派活方在消息里请对方做完用 `send_to_session` 发回，或自己用 `get_task_digest` 查；用户本人也是这样跟进任务的。

## 历史查询的大结果分页

历史工具 `list_sessions`、`get_chat_history`、`search_chat_history` 的 `limit` 是条数上限。
源设备另按完整记录约 64 KiB 的软预算提前分页，消息、搜索命中及其上下文不被截断；
单条记录超过预算时仍完整返回，保证继续读取可以前进。调用方以 `hasMore` / `nextCursor`
续读，不以返回条数少于 limit 判断结束。原始历史不改写、不另存摘要，所有 Harness 共用；
跨电脑沿源设备同一查询与游标，旧设备保留其原有分页行为。
搜索预算仅由历史工具入口启用；界面搜索和学习证据等内部消费者保留按条数取页。
工具搜索逐条读取上下文并累计预算，到达边界后停止后续读取；游标保留未返回命中的位置。

## 社区插件贡献

普通个人作者的独立入口为 `ghost_contribution_prepare`、`ghost_contribution_submit`、
`ghost_contribution_status`、`ghost_contribution_stop`、`ghost_my_plugins`、`ghost_cancel_plugin_review`，由 `cindy-tools`
直接提供工具说明。手动和 AI 复用 Host 的精确安装快照、操作键、回执及个人读取接口；AI 不拿到
Bearer、PUT 票据或受管文件路径。公开写入遵循当前任务 Full Access / Auto / Ask，不加最后人工点击。
共享任务访客不得借用 Host 账号读取个人插件发布资料或执行发布。插件创建的任务、Worker 和
收到插件消息的普通任务沿相同账号边界与任务权限执行；插件来源标签不另设投稿门槛，人工审核不由 Agent 执行。
客户端提交边界见 [社区贡献实现说明](../plugin-community-contribution.md)。

2026-10-16：个人发布 prepare 返回包内 releaseNotes 和远端只读预检；submit 前重新校验所见快照内容。
`ghost_cancel_plugin_review` 使用本人版本的精确 revision，区分停止上传与取消审核，沿现有 Full Access/Auto/Ask 授权。
旧版本包仍可安装，成功提审后的同版本不再支持改包重提。

自动化任务的 Webhook 触发（2026-11-04 更新）：桌面任务表单与 `schedule_create` / `schedule_update` 共用 `webhookTrigger`（含事件筛选和发送方 `source`），`schedule_get` 返回接收地址和状态。设置密钥（生成或粘贴）和更换地址只由用户在任务所在电脑的详情操作，这是凭证规则带来的有意差异：明文不能进入任务记录，工具参数夹带密钥会被拒绝。账号管理与用户能力一致：`schedule_webhook_list` 查看本账号所有电脑的地址及用量，`schedule_webhook_release` 释放离线旧电脑的名额；`schedule_webhook_restore` 明确重新连接，支持 `device` 选择在线目标电脑，恢复后仍须用户配置密钥。第一步 scheduler 类目索引说明账号范围与离线释放。写操作经过现有权限。规则见 [schedule-webhook-trigger.md](schedule-webhook-trigger.md)。使用 Webhook 需要 Cindy 账号：未登录或没有接收服务时 Agent 开启报错，表单隐藏入口；可用性由任务所在电脑的 `webhook-receiver` 决定。

Webhook 跨电脑配置（2026-11-06）：`schedule_create` / `schedule_update` 的 `device` 可设置或清空目标电脑的 `webhookTrigger`。第一步 scheduler 类目索引即说明触发配置可指定电脑，并区分密钥和普通地址轮换仍由用户在目标电脑详情操作。沿用同账号远程控制权限，写前检查目标的 `supportsScheduleWebhookTrigger`，开启时再检查其 `webhook-receiver`；旧版本或不可用目标明确报错，清空不要求接收服务可用。`schedule_get` 指定电脑或 `all` 查询也返回目标电脑的 `webhookStatus`：通过现有只读状态通道补取，失败时明确报告该电脑查询失败，两次读取之间及返回前复核账号。未增加密钥工具或跨账号权限。

自动化与例行任务的插件前置检查（2026-10-31；`routine_save` 已于 2026-11-08 移除）：桌面「前置检查」与 `schedule_create` / `schedule_update` 共用 `preRunPlugin`（插件实例 id + 出错处理），Agent 与用户能力一致；只能在插件所在的电脑上设置，跨电脑的 `schedule_update` 明确拒绝。

自动化截止时间：桌面创建与编辑表单、项目自动化配置和 `schedule_create` / `schedule_update` 共用 `expireAt`。到期后不再自动启动，已开始的运行允许完成；手动立即运行仍可使用。桌面按编辑设备的本地时区显示，保存绝对时间戳；`schedule_update` 省略表示保留，传 `null` 表示清除，本机与跨电脑一致。手机端没有自动化管理入口。

伙伴例行任务送达与发现（2026-10-30；2026-11-08 起 V2 不再适用：`routine_save`、`routine_delivery_targets` 与 `routineTools` 已移除）：Pi 直接 `routine_save` 与 helper 同时提供 `modelOverride`、`sessionMode`、`delivery`；伙伴 essential tools 提供 `schedule_list_models` 和 `routine_delivery_targets`。价格与能力来自实际连接来源，保留 unknown；本机位置 `local` 保存为 null。桌面、Agent 和另一电脑上的设置共用 `routineTools`，默认结果直接显示在发起伙伴主任务；显式处理才唤醒模型，IM 只使用已连接机器人的已知收件人。执行和送达失败分开记录，静默检查仍静默。

可见消息提及自动关联，用户、Agent 和已批准的 `github` 插件可显式添加、移除与恢复。Agent 与插件也可按 PR 查找所选电脑上的关联任务。插件管理关联须明确指定任务，写入由目标宿主保存插件来源。查询工具不创建关联，展示与后台跟进独立。缓存、游标与跨端兼容见 [GitHub 状态与关联](github-status-and-associations.md)。

### 普通提问入口（2026-11-08）

Claude Code／Pi 的非阻塞澄清恢复独立的 `ask_user_question_async`；Pi 同步展示为直接工具，
无需先检索 MCP。Codex 保持原生提问入口。独立的 `request_input_handoff` 处理窗口与截图二维码，
三个 Harness 直接可发现。可选 `fields` 描述经过界面与截图确认的逻辑字段，由宿主核对并将分段验证码组织为一个输入框（见 [代输入](input-handoff.md#11-ai-组织当前表单2026-11-16)）；Grok 登录恢复 auth 类目的 `start_grok_device_login`。移除 `ask_owner`，
既有同步提问、卡片和回答生命周期保持不变。

三种 Harness 都直接列出 `manage_user_questions`，无需先猜能力名称；只管理当前任务的
异步问题，Codex 提问仍使用原生终端协议。模型可列出未答题，再逐题带原因撤回。
界面保留撤回原因和正在编辑的草稿，可由用户主动补充发送；撤回不等于回答或授权。
任务结束本身不撤题。审查提醒写在该工具描述与共享提问工具描述中，不修改全局系统提示。

自动任务、worker 汇报和自动续跑不会替用户撤题。失效且未回答的问题在历史中保留
「未回答」和题干，已撤回的显示原因，正文不另复制一份。撤回后已编辑的选项与文字
合成可编辑补充，只保留发送补充与关闭操作。用户在原轮次结束后回答时附带适用性提示，
提醒模型核对当前状态、避免重复已完成操作；这段上下文不属于用户回答或新增授权。

### 同账号电脑开启远控的授权请求（2026-11-10）

用户可在目标电脑本机开启远程控制；Agent 的 `request_remote_control` 可请求该电脑显示
本机确认框，用户直接点击开启，不必另找设置。工具发现为 `devices.remote-consent`，
精确目标来自 `list_machines`。此入口只请求确认，不能远程改开关；原任务收到 enabled 后
继续工作。未授权消息通道与普通远控命令分离，详情见 [机器能力](cindy-machines.md)。

### 同局域网代理 WOL 远程唤醒（2026-12-03，提案，待维护者确认）

用户可在桌面与手机设备列表通过同一局域网在线的同账号 Cindy 电脑唤醒离线电脑；Agent 对应提供
`wake_machine` 工具，发现入口为 `devices.wol`，精确目标来自 `list_machines`（离线电脑附带
`wol.canWake` 与可用代理列表）。共享任务访客拒绝；只接受当前账号已登记且已缓存合法单播 MAC 的
电脑，不接受任意 MAC，旧代理端返回 `WOL_PROXY_UPDATE_REQUIRED` 并提示升级。详情见
[机器能力](cindy-machines.md) 与 [局域网代理 WOL](../dev-rules/protocol-compatibility/device-link-wol.md)。

### GitHub App 自动任务（2026-11-11，测试）

Desktop 来源选择与 `schedule_create/update` 共用 `source={preset:"github-app",repositories:["owner/repository"]}`
和事件筛选；Agent 可按既有 `device` 选择运行电脑。连接账号仍在目标电脑的 GitHub 插件完成，工具不接收
OAuth 代码、App 密钥或任务签名密钥。`schedule_get.webhookStatus` 返回接收状态，不伪造专属地址。
旧执行端明确拒绝未知来源；旧控制端省略来源的编辑保持既有配置。手机当前保留／读取该配置，新增来源
表单只在 Desktop；不把控制端本机的登录状态冒充运行电脑的连接状态。

### 项目资料（2026-11-13）

项目创建（2026-11-16）：`create_project` 与桌面／手机共用创建入口，省略 `working_dir` 按名称或仓库名自动分配目录，`icon` 与 `directories` 可随创建一起保存，返回 `project_key` 和目标 `device`，`repository_url` 克隆 GitHub／GitLab／Git HTTPS 或 SSH 地址，`device` 指定同账号电脑。第一层 `projects.management` 索引可发现这些用法。远端自动创建／克隆要求 settingsVersion >= 7，旧端保留已有目录注册；失败不回落到本机。现有共享访客与 SSH 任务边界保持不变。

`update_project_info` 与桌面／手机共用项目名称和图标保存入口，支持 `device` 指定同账号电脑。
`projects.management` 第一层索引可发现；共享任务访客沿用既有拒绝规则，未升级的目标明确返回不支持。
不移动主目录。2026-11-15：`get_project_info` 读回项目资料和目录权限；`update_project_info` 的 profile 支持项目目录完整列表（path/access）；界面统一称目录，不提供权限切换，新目录使用 write，既有授权保留，新建表单与设置共用保存入口，任务从下一轮继承，旧任务单独授权保留。两项工具均在 projects.management 首层索引可发现；远端要求 settingsVersion >= 6。

2026-11-18：目录／仓库操作使用现有任务权限模式（Full Access／Auto／Ask），不继承 helper 的静默授权；手动选择目录沿 Main 的一次性选择凭据，无额外确认。Desktop 与 Node Host 共用项目工具回调；`get_project_info` 补充主目录和版本信息。完整授权矩阵见[项目设置](project-settings.md#授权与-ai-工具2026-11-18)。

项目图标颜色：`update_project_info` 的 icon 接受 `symbol:Rocket:blue` 等白名单颜色，走同一资料保存入口；连接旧主机时检查 v3 能力，默认颜色省略后缀。字母支持 `text:CY:blue` 等相同色板，远端检查 v5，默认仍是 `text:CY`。

项目自动图标：`get_project_icon` 与设置页共用主机发现／缓存入口，支持跨电脑查询来源及候选；`update_project_info` 传 null 恢复自动，传候选 data URI 主动采用头像。共享任务访客不开放该读写能力。

普通自动化和 Agent 的 `schedule_create / schedule_update` 均可配置指定 GitHub PR 的状态、合并、评审、CI 触发条件（`prTrigger`），见 [单条 GitHub PR](schedule-webhook-trigger.md#单条-github-pr)。
