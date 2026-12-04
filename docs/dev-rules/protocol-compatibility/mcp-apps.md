# MCP Apps

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

页面 iframe 沙箱允许 `allow-scripts allow-same-origin allow-forms`；`allow-forms` 仅让 submit 事件分发，
页面在监听器中 `preventDefault()` 后通过工具桥接提交；宿主在 window 冒泡监听末尾（含页面自己的 window 监听器之后）取消尚未取消的默认提交，
并令直接 `form.submit()` 不执行；`method="dialog"` 只关闭对话框、不导航，保留原生行为。前置代码在显式 open 和隐式 write/writeln 替换文档后恢复监听。Desktop（本机与远程）和 Mobile
始终保留 CSP `form-action 'none'`，禁止任何地址的原生表单提交，不新增网络出口。
旧执行端和旧查看端没有该沙箱能力，依赖 submit 事件的插件需声明 `minCindyVersion: 0.1.122-beta`，两端升级。

McpAppDocument 增量增加可选的 sdk: { source }，由执行电脑从与 AppBridge 同版本的
官方依赖提供，随临时 View 转发，不写入卡片。新查看端为所有页面准备表单前置代码和 SDK importmap，
无须检测初始 HTML 的 JavaScript；作者已有的 imports、前缀及 null 映射优先，BOM/doctype 保持正确位置。
本机 SDK 从内存按同源地址供给，远程/Mobile 默认沿用 sdk.source；可选引用协商见下节。
open 结果沿用现有 invokeTransfer gzip 协商，自建中转继续透明转发既有 invoke/invoke-result。
旧查看端忽略 sdk，旧 Host 缺字段时新查看端照常打开文档；此时 SDK 地址不可用，只使对应 import 失败，
不影响自带 SDK、作者映射或不用 SDK 的页面。显式或隐式整页替换、外部模块和计算 import 均无需源码探测。
页面本身的远程预算维持原限制；页面合格但附带 SDK 超限时，仅省略 sdk 并记录明确原因，仍打开页面。
由于不再检测是否使用 SDK，此取舍优先保证存量页面可用；该 View 若依赖裸 SDK import，导入会失败。
完整宿主 SDK 能力需执行端和查看端都升级，插件 minCindyVersion 为 0.1.122-beta。
重复 ui/initialize 仅更换当前 View 的文档代次：取消旧请求、审批并丢弃旧回复，已发出的初始工具输入/结果不重放，未发出的在初始化后送达，
保留卡片、已授予的附件投影与最新 hostContext；不改变安装批准、持久记录、channel 或手机原生配置。
新 Host 的每个事件都携带 generation（首份文档为 0）。查看端在转发前按当前代次丢弃途中旧回复；
事件缺 generation 表示旧执行端，新查看端不按代次过滤、保持旧行为；旧查看端忽略该字段。完整换页隔离仍要求执行端和查看端均升级。

标准 MCP Apps 使用 `io.modelcontextprotocol/ui` 扩展及官方 `2026-01-26` 协议。

插件页面 CSP 的各 origin 必须由 `network.hosts` 声明覆盖。原普通域名和 `*.domain` 的主机名匹配保留；
精确 HTTP(S)/WS(S) origin 使用标准 URL 规范化后的协议、主机与端口完全匹配，不允许通配主机或端口。
不改变 network 声明校验、CSP 生成或已有安装批准。两仓 plugin-protocol 同步该校验修复；
旧版本会拒绝仅由精确 origin 覆盖的页面清单，新旧版本可以独立升级，不改变现有有效清单的行为。


尚未发布的本机插件界面增量在 v3 `mcpApps.host` 声明视图、位置、命令和能力，仍引用
`mcpApps.ui.resources` 并复用标准 AppBridge。`open-resource` 仅本机支持真正的无任务来源；
原远程操作继续要求真实任务，不扩大 device-link allowlist、relay 或 Mobile 原生能力。
Host UI 以整版安装/更新批准有效、已启用及当前 manifest 声明为准，不另存分项批准。
本机位置增量 `composer.header` 复用原生控件与弹层入口；旧端保留该声明但不挂载，既有位置与批准记录不变，无跨端协议变化。
本机目录菜单位置 `workdir.menu` 随可选贡献声明生效。旧端忽略该位置和状态栏按钮的 `fontSize`，已有入口继续可用；无需迁移回执或同步更新远程端。
旧 receipt 的 `approvedHostUi` 字段读到即忽略，不迁移、不删数据；旧页面批准与原工具审批保持不变。
原生入口、具名页面工具及无任务全局工具不套用 Agent MCP 策略或调用时确认，仍校验归属、版本、声明与来源 ticket。
原生控件订阅/状态沿现有管子与本机用途受限 IPC，消息正文不新增落库前查询。
`message.menu` 复用贡献项的显式批准和原动作执行；只接菜单动作，关闭的菜单不成为状态消费者。
作者契约与兼容范围见[插件界面扩展](../../../apps/desktop/resources/system-skills/cindy-plugin-creator/references/plugin-host-ui.md)。

客户端新增独立 `maker:mcp-apps:v1` channel，复用 device-link 的同账号调用与错误协议，
不改变已有 channel、relay 帧或服务端 schema；Mobile 原生承载与指纹影响见本节末尾。
App 卡片是既有 assistant 消息 content 的可选 `mcpApp` 字段，且必须有 Main 写入的
`agentMeta.mcpApp` 标记；旧客户端不解析该字段，仍可阅读原工具返回的文本。
新控制端连接旧 Host 时拒绝该 channel 并提示更新执行电脑，不回退到执行任意 HTML。
完整卡片交互需要执行电脑和查看端都支持 MCP Apps。共享任务访客继续使用卡片历史摘要。
共享访客的消息历史与推送只携带 `content.mcpAppHistory: { version: 1, title, text }`，
不发送完整 `mcpApp`、调用参数、服务器身份、schema、structuredContent 或 View-only `_meta`；
`text` 仅来自结果的 text 块。同账号与本机继续读取完整记录，持久化数据不变。
新查看端将摘要呈现为原有只读卡片；旧查看端不支持该摘要时不提供交互，完整只读显示需更新查看端。

查看端只传标准 JSON-RPC 和界面环境；执行 Host 持有 MCP 连接、账号归属、工具可见性与
审批决定。View 绑定 owner、task、card、caller 与配置版本，清空、回退、账号切换或配置
撤销后旧操作失效。轮询可有界重试，工具调用、消息发送与创建申请不自动重放。
远程外链动作单独传给控制端，在当前查看设备打开，不在执行电脑打开。
新远程查看端打开前通过同一 channel 的一次性 `authorize-link`（`viewId` / `linkId`）
向执行 Host 复核当前卡片、账号、配置与未结束的外链请求，且只接受显式
`{ authorized: true, validForMs: 30000 }` 回执。Host 原子认领请求并把原 10 秒待授权
计时替换为 30 秒结果等待，拒绝重复认领；控制端用单调时钟把整个授权往返计入
有效期，在打开浏览器前拒绝过期回包。期限内仍由 `link-result` 返回实际打开结果，
结果丢失或 View 销毁会失败收尾。旧 Host 拒绝该增量操作、回执缺失或没有有效期时不打开外链，
该次请求按失败收尾，完整外链交互需更新执行电脑；不降级为跳过授权，也不自动重放。
旧查看端可继续连接新 Host 并忽略新增回执字段，完整打开前复核需查看端更新；
没有修改既有请求字段、channel、权限范围或原生指纹。
兼容矩阵、可选能力声明与验证入口见 [MCP Apps 接入](../../mcp-apps.md)。
Desktop 远程卡片复用查看端 Main 验证真实 frame 的通道；本机 IPC 的 `deviceId` 只选择
目标，不跨 device-link 传递。Main 保存远端 View 绑定，顶层 Renderer 只提交界面控制，
不能通过通用 `deviceLink.invoke` 发送 MCP Apps RPC，也不能提供 HTML 或指定 frame 的
目标 View。新查看端 Main 可连接既有 v1 Host，外链仍要求 `authorize-link` 明确回执；
Mobile 和旧查看端的 wire 保持原样，完整 frame 边界需更新 Desktop 查看端。
没有新增 channel、allowlist、relay 或原生配置。回归见 `remoteViews.test.ts`。

已安装插件的页面可用原 `ui/open-link` 打开 `cindy://session/…` 与
`get_settings_link` 生成的 `cindy://settings-link/…`。本机、同账号远程查看与 Mobile
均由查看端导航。远程 Desktop 和 Mobile 缺设备的任务链接以 View 绑定的执行电脑为目标。
执行端以实际安装和可信查看者身份判断。共享任务访客与自定义 MCP 无内链授权。
同账号新查看端只在 `open` / `open-session` 的 `context` 中声明 `cindy/open-link: true`。
新执行端只在建立 View 时读取这个标记，旧执行端的链接处理不使用它。旧查看端不发标记。两种组合都只失败
该次内链，保留页面和 HTTP(S)，也不会把未知协议的打开事件交给旧查看端。成功的内链
沿用 `authorize-link`、poll 和 `link-result`，无需新增网络通道或原生依赖。
本机与远控 Desktop 的 open IPC 只返回 `viewId`、`transport: "sandbox"` 与 `prefersBorder`，
用于同版本 Main/Renderer 切换到 Main 验证真实 frame 的直连通道。凭证读取的 HTML、CSP 与
资源策略只由 Main 供给隔离 frame，不进入顶层 Renderer。该描述符不向远程设备返回；
Mobile 和 Desktop Main 之间的远程 v1 仍传完整文档，原有 channel 不变。Mobile 在原生
HTML 资源模块增加独立 App 资源额度和内联承载视图，
以不同来源隔离 proxy/App，并保留卸载后的有界 teardown；这改变 iOS/Android runtime
fingerprint，须遵守 [冷更边界](../mobile-development.md#原生配置与-runtime-fingerprint冷更边界)。
旧 Mobile binary 保留卡片文本并提示更新手机，不回退到同源或 opaque-origin srcdoc。


## 插件页面任务

Session 元数据新增 `source: "plugin-page"` 和可选 `pluginSession: { instanceId, name }`。桌面使用现有插件任务回执按 Session ID 投影来源。来源安装凭证、页面 ID 和业务数据留在原提供端。独立 Host 的共用 Session 读取使用原查询。桌面和手机继续使用现有 Session 列表、详情和变更通路。

`updatePage` 增量接受 `hoverText`、`preview` 和 `phase`。原提供端仍按 Session、插件实例和已绑定页面校验。预览沿 Session 原有 `preview` 字段传输，可选 `pluginPageHoverText` 和 `pluginPageActivityPhase` 随现有列表、详情及 `local-db:sessions:patched` 同步。旧浏览端可忽略新增字段，旧回执无需回填。未读和共享授权复用现有通路，页面资源与安装批准的判据维持原契约。

既有 `maker:mcp-apps:v1` 增量接受 `open-session`。调用的首参数是 Session ID，操作可带 `openId`、`sdkCacheHashes` 和显示环境。原提供端按账号库内的任务及回执解析已启用插件的获准具名视图。浏览端按当前任务的实际来源电脑转发。打开响应可带原提供端视图声明的 `readyWhen: "document-load"`，桌面沙箱描述符也保留该字段。文档模式等待当前资源完成加载，省略或不识别该字段时等待 SDK 初始化成功。旧卡片沿用原显示行为，安装批准和权限仍按原视图绑定执行。资源供给、上下文、标准 RPC、取消和关闭沿用已绑定 View 的协议及预算；开页和 poll 沿用不写共享结果缓存的选项。

共享链接沿用现有成员及任务校验。页面打开和初始化须有该任务的 `history.read`，交互调用须有该任务的 `input.send`。回执沿 View 的 caller、Session 和账号代次校验。未授权访客的历史卡片仍只有旧摘要。执行端以 `MCP_APP_PLUGIN_DISABLED`、`MCP_APP_PLUGIN_UNINSTALLED` 分别报告缺少可运行插件的两种原因。

作者用 `cindy.tasks.capabilities().operations` 探测 `createPage` 和 `updatePage`。已安装插件原批准按现有规则有效。旧客户端继续使用原 Session 和卡片协议。页面任务需查看端和原提供端均支持 `open-session`，旧执行端拒绝该操作时只影响该页。新增数据走已有 invoke/invoke-result 和 Session 事件，官方及自建中转透明转发。Mobile 使用既有 WebView 隔离与供片模块，原生接口未变化。

实现位于 `mcp-apps/pluginSession.ts`、`mcp-apps/operations.ts`、`mcp-apps/remoteViews.ts`、`sharedTaskDispatch.ts` 与 Mobile `PluginSessionPage.tsx`。定向回归见 `pluginSession.test.ts`、`pluginServer.test.ts`、`remoteViews.test.ts`、`sharedTaskDispatch.test.ts` 和 Mobile `mcpAppCard.test.tsx`。

## 单卡页面状态

执行端增量接受 `cindy/view-state/set`，参数仅 `{state: JSON对象或null}`，整体替换。
初始化成功且读取恢复值成功时，在 `hostCapabilities.experimental['cindy/view-state']`
声明 `{version:1,maxBytes:65536,maxSessionBytes:1048576}`，仅在该次
`hostContext['cindy/view-state']` 交还快照。查看端自报同名字段和未来标准viewState被剔除，
环境更新不能覆盖；读取失败／超时不声明能力，不能让页面覆盖未见到的旧值。
保存确认只在事务提交之后，单页一个在途批次及一个最新待写批次，最多32个未完成请求；
合并请求共享提交结果，不自动重试。错误-32602为值或额度不合法，-32603为暂不可存，
卡片／账号失效沿既有权限错误。只接受深度16／8192节点内JSON，拒绝本机resource_link，
因此既有跨端本机文件隔离扫描不需放宽。状态只交该页，不进消息、模型或MCP服务端。

状态在执行端账号库独立表持久化，按消息绑定任务、serverRevision及插件实例；读取不写库。
删除消息整批清理、删除任务及旁聊同事务清理，账号库就绪一次补扫其它deleted任务；
清空、rewind、归档、卸载保留。并发是后提交覆盖，既有开页不会收到更新广播。
数据库沿用现有migration准入规则：已升级的库不能由不支持该migration的旧版程序打开；
不能把跨端可选字段兼容当作数据库可降级，也不得删除migration或手改schema版本绕过准入。

新增消息仍装进既有op:message，初始化响应仍走现有poll；remoteViews仅清理链接状态，
不投影掉扩展字段。原始状态请求不需要手机／远程查看新增操作、白名单、资源模块或原生配置。
新执行端+旧查看端按既有JSON透传可用；旧执行端不声明能力，新页面必须降级。
自建中转继续透明转发已有加密invoke/invoke-result，不新增relay帧或服务端字段；
官方／自建中转的手机和双控制端互通仍需实机验收，单元测试不能替代该验收。
请求失败只影响本次保存，不关闭peer或共享relay、不发起后台重放；一台查看端静默不得影响另一台。
执行端先升级即可使用原始请求；JS／React 辅助模块的查看端供给与兼容见下节。

实现：mcp-apps/viewState.ts、viewStateStore.ts、host.ts、service.ts；DB事务在
localDb/worker/opHandlers/mcpAppViewState.ts，由文件worker与inline worker共用。
回归：viewState.test.ts及localDb/client的tx.test.ts，覆盖回执、合并、读取失败、恢复与删除。

## 内置页面状态辅助模块

临时 `McpAppDocument.sdk` 新增可选 `addons['cindy/view-state']: { source, reactSource }`，
由执行端提供固定的两个 ESM 模块；不改变官方 `sdk.source`，不写卡片、不改状态 RPC。
新 Desktop/Mobile 查看端将它们按同源固定路径供给，importmap 名称为 `@cindy/ext-apps`、
`@cindy/ext-apps/react`。作者 exact/prefix/null/scopes 映射保留；不注入 React 或替换官方 SDK。
远程预算先移除 addons，再沿既有 SDK/HTML 预算降级；坏 addons 元数据不丢原 SDK。
旧查看端忽略 addons，旧执行端不提供 addons；模块缺失时页面用动态 import catch 保持本地 UI。
模块存在仍须按初始化能力保存，读失败未声明能力时不写。隐藏后停止计时器与新请求。

沿用既有 open/invoke-result 业务 payload 和 invokeTransfer 压缩，不改 device-link 顶层字段、
allowlist、签名或 relay 解析。官方和自建中转均透明转发既有加密消息，无新增中转适配；
服务端不参与模块解析。执行端与查看端可独立升级，完整模块使用需要双方支持。
Mobile 只增加现有原生 startApp manifest 的两个 JS 文件和共享 importmap，原生 API 不变；
发版判断仍以同环境 fingerprint 对比为准。PAGE-GENERATION 的 CDN 随对应客户端发版更新。

## 共享结果缓存

反复读取的大内容不要和每次都变的随机值放在一起；确实需要随机值时，这类结果不进共享结果缓存。
远程 MCP App 的 open（随机 openId）和 poll（推进的 after）在 Desktop/Mobile 控制端显式传入
本地 noResultCache 选项：不发送 ifNoneMatch、不记入 InvokeResultCache，但保留 gzip。
默认调用以及会话列表、历史页的缓存、notModified 和增量逻辑不变。选项不进入 wire，
不改变 channel、allowlist 或 relay，自建中转继续透明转发既有帧。

## 远程 SDK 引用协商

open 增加独立可选字段 `sdkCacheHashes: string[]`（最多 8 个小写 SHA-256 hex），
不放进 context，不交给页面的 hostContext。哈希是 UTF-8 编码的固定 JSON 元组
`[sdk.source, sdk.addons?.['cindy/view-state']?.source ?? null, sdk.addons?.['cindy/view-state']?.reactSource ?? null]`
的 SHA-256，覆盖官方模块与两个辅助模块的实际字节，不只比较应用版本号。
执行端沿用原有授权/open 流程，在文档预算检查之前，只有当前 SDK 哈希被查看端明确声明时，
才省略 sdk、返回可选的 `sdkRef: string`。未声明或未命中时，沿用原来超预算先删 addons、
再删 SDK 的顺序；引用本身仍超预算时也省略，不减少原有 SDK-less 页面上限。
这不改变原有 `sdk.source` 类型，不增加 channel、allowlist、relay 帧或新操作。

查看端只声明本地确实持有的模块，缓存按账号代次和执行设备隔离，进程内最多 8 项、
总计 4 Mi 字符，重启丢弃。请求发出时固定所声明的模块引用，途中淘汰不会使它失效。
引用未知/不匹配时，先 teardown 尚未挂载的 View，再以空哈希列表最多重新 open 一次；
不得重放页面工具或重启 peer/relay。仍返回无来源引用则关闭它并按无效文档失败。
哈希计算失败时保留完整来源路径，不因缓存优化阻断有效页面。

| 执行端 | 查看端 | 行为 |
| --- | --- | --- |
| 旧 | 旧 | 原完整 source 流程 |
| 旧 | 新 | 旧 open schema 丢弃未知字段，继续完整 source |
| 新 | 旧 | 无哈希声明，继续完整 source |
| 新 | 新 | 首次/重启/未命中回完整 source；命中只回 sdkRef，由本地模块还原 |

Desktop Main 和 Mobile JS 复用同一个引用缓存实现；Mobile 用已有的 SHA-256 能力，
不改原生配置。自建中转仍只转发既有签名 invoke/invoke-result，不解析应用字段，
无需升级中转；新旧请求合同与双控制端隔离通过真实自建中转互通验证。
历史二进制及真实设备的大页面、后台切换仍需单独实机验收，合同夹具不能替代这些证据。

## 长轮询与大文档的容量约束

后续调度设计必须让长轮询不占前台操作名额，功能上限不能等于通道上限；
控制端发往同一执行端的总在途量须同时满足执行端对每台控制端的上限，并为用户操作留余量。
不能只提高控制端名额，也不能把所有 poll 塞进很小的共享后台池。当前每 View poll 的
既有调度在本次传输优化中保持不变，是否增加独立名额须先实测 4 张可见卡的前台排队和事件延迟。

单份远程文档上限与同时在途总量必须分别核对：不得降低既有约 4 MiB 单份上限来缓解并发，
否则已能打开的页面会退化；缓存/压缩后的大小不能代表解码后内存。验收用约 3.9 MiB 难压缩
页面同时打开 4 张，记录两端内存、传输量、排队和失败半径。冷缓存并发请求可能各传一份 SDK，
不能把“后续串行命中省字节”写成“并发首次只传一份”；长轮询合并仍留待独立方案。

独立验收实测（Electron 42.11.12、iOS 26.5 测试环境，非手机真机）：约 3.9 MiB 大页面
每次 open 都传未压缩的 4,090,021 B；同时打开 4 张时，同期读历史约 3.6 秒，手机发消息
从点击到成功约 3.0 秒，未出现 BACKPRESSURE。这是本次验收环境的数据，不是吞吐保证。
是否应在代码里限制同时传输的大结果数量，仍待评估；本次不改并发调度或单份上限。

该次大页面验收发生在“先引用、后预算”修复之前：冷开没有哈希声明，SDK 仍可能因预算被省略，
依赖宿主 SDK import 的页面会 404 并最终 MCP_APP_INITIALIZATION_TIMEOUT。这是原有冷开限制；
本次只修复已有匹配字节的暖开，尚未对该补丁重做远程实机验收。是否声明查看端内置 SDK 的
哈希属于后续设计事项，本次不实现。

## 卡片来源、宿主按钮与固定尺寸（2026-11-16）

本机 composer 附件能力沿用现有本地沙箱和 `maker:mcp-apps:v1`，只在执行电脑本机 View 的
初始化能力里可选声明 `cindy/composer-attachment`，不加入 device-link、relay 或手机协议。
资源读取和落盘在执行端完成，远程查看端、手机、共享访客与 Node Host 不声明也不处理该能力。
旧查看端忽略该可选能力，页面必须在动态导入失败或能力缺失时继续可用。
macOS 与 Windows 的已验证组合（目前为 Electron 42）额外声明 `drag: {version: 1}`。本地页面通过
`cindy/composer-attachment/drag-ticket` 为本卡已有资源申请 30 秒一次性票。每 View 每分钟
最多申请 60 次。只有来源窗口中同任务的输入框可以兑换；挂起、关闭、文档替换和撤权均使票失效。
兑换复用按钮的读取、校验、去重和限频。其它平台保留原按钮，旧插件无需改清单或重新批准。

公开 `mcpAppHistory` version 1 增加可选 `plugin: {name,source?}` 与 `customMcp: {name}`。
source 是宿主记录的生成时快照，只包含 `{kind: "official"|"organization"|"market"|"third-party"|"local"|"unknown"}`；
同账号与共享访客历史均不发送 namespace，公开 organization 无 namespace 仍按市场来源显示。
Host 侧 installationSource 的 namespace 校验、插件详情与安装确认保持不变。
自定义 MCP 的 name 由执行 Host 从用户配置的 CustomMcpConfig.name 写入私有工具 `_meta["cindy/custom-mcp"]`，
覆盖服务自报的同名字段；公开投影只保留 name，不含服务 ID、slug、地址、端口、请求头或凭证。
旧端 title 同时得到「服务名 · 自定义 MCP」；名称为生成时快照，改名不改旧卡片，不在渲染时回查配置。
兼容早期 `customMcp: true` 和缺失/非法 name：回退原工具标题/工具名，不能因此丢掉整张卡。
新查看端遇到未知 source kind 按 unknown 提示，旧卡片缺 source 不加来源标签。
旧端继续读 title/text，title 保留插件名与例外来源文字；没有向公开历史加入私有参数、服务器身份或凭据。
已安装插件投影和安装确认增加可选 `installationSource`，旧 `trust.level` 与 `consent.trust` 值域、权限和批准语义均不变。
旧手机允许未知可选字段，仍按原 trust 四值校验。新手机连接旧 Host 时缺来源的确认显示来源未知，不猜市场身份。

资源可选 `hostFullscreenButton` 映射为 `_meta["cindy/host-fullscreen-button"]`；默认 true，false 只控制宿主按钮。
旧 manifest 解析器保留未知资源字段，因此不会拒装；若作者必须隐藏旧宿主按钮，需按实际发布版本设置 minCindyVersion。
新 Host 在既有 `ui/notifications/host-context-changed` 中发布可选 `cindy/host-controls: {fullscreenButton:boolean}`，
取当前资源设置、Host 与 App 显示模式能力交集。新查看端仅在明确 true 时显示按钮；旧 Host 缺字段时隐藏，旧查看端忽略。
本机和远控 Desktop 沿原沙箱消息观察通道接收，不新增 channel、操作或 relay 字段，按钮走原 displayMode 校验。
手机始终只提供 inline，忽略按钮字段。

页签及全屏使用标准 containerDimensions 的 `{width,height}` 分支；对话保持 `{width,maxHeight}`，
尺寸变化沿原 context 操作发送，隐藏/零尺寸不发送。无存储迁移，不重新批准插件。
Mobile 仅 JS/TS 展示与文案修改，无原生依赖、配置或接口变化，可随热更新交付；最终指纹仍以 CI 同环境比较为准。

插件资源可声明可选的 `initialHeight`。新宿主将有限数字取整并限制在 80–720 CSS px，写入资源和生成时的卡片元数据 `cindy/initial-height`，公开历史 v1 只投影 `initialHeight`。新包声明非有限数字或非数字时校验失败。旧端忽略此字段，新端读取历史安装或历史卡片时只忽略无效高度，页面与原有批准仍然可用。导出已装插件会保留原始声明；将这份文件作为新包本地安装或重新提审时，作者须先修正无效高度。每台查看设备记下的实测宽高仅存本机，不经 device-link。此提示不提高插件最低宿主版本。
