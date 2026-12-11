# Host 通道覆盖清单（脚本生成）

> 由 `node scripts/host-channel-coverage.mjs` 生成，不要手工修改。本文件只有固定说明和逐通道一行（按通道名排序），
> 各类计数、巡检调用汇总与排行打印在脚本的标准输出和 `--json` 里，CI 的 `pnpm check:host-channels` 也写进 job summary；
> 行号只在 `--json` 里。归属规则正本在脚本的 `OWNERSHIP_RULES`。

统计对象是桌面主进程（`apps/desktop/src/main`，不含测试）里所有 `ipcMain.handle/on`
及其包装函数注册的通道；注册、调用次数和排行均按 `(kind, channel)` 区分。

计数报告 v2 分别保存同名 invoke / event。旧报告按记录的 `kind` 归类；若旧采样已混算，无法事后拆分，需重新采样。

## 分类

| 分类 | 含义 |
|---|---|
| contract | 按通道名及调用类型匹配 Host 合同、通用路由或预取登记；客户端窗口转发给 Host，或从 Host 预取后同步回答 |
| legacy | 旧版桌面兼容或预留入口，保留原处理器，当前客户端界面不依赖它 |
| client | 客户端模式自己的通道（连接状态、重连） |
| **A** | 必须由后台处理：读写后台持有的数据或运行状态 |
| **B** | 由 Desktop 承担：窗口能力及明确保留的过渡期通道 |
| **W** | 窗口本地职责：本机设置、展示缓存和桌面启动状态 |
| **S** | 同步通道（给 `event.returnValue` 赋值）：不能转发给 Host |
| 　S·本地 | 同步·本地（窗口读 profile：界面设置与首帧提示） |
| 　S·镜像 | 同步·数据归 Host（需窗口缓存镜像） |
| **R** | 回执通道：主进程向界面要数据，界面回执；先不排期 |
| **C** | 跨两边。两段式按接通状态区分；已接通的两段式和设备互联入口不计入 Host 待办 |
| 　C-后台 | |
| 　C-两段式（窗口做界面动作，数据调 Host） | |
| 　C-两段式（两半已接通） | |
| 　C-设备互联（两半已接通） | |
| 　C-窗口本地 | |
| 　C-专项设计（安全边界） | |

**真正要 Host 做的 = A + C-后台 + C-两段式中需 Host 处理的通道。** 同步通道（S）与回执通道（R）单列，不在 A 里；C-窗口本地与 C-专项设计不计入。**窗口类** = B + W + S·本地 + C-窗口本地 + C-两段式的纯窗口半段，客户端模式下应由窗口本地照常处理。

- S·本地：界面设置与登录首帧提示，由窗口本地读同一份 profile 文件，客户端模式下照常注册（登录状态本身仍以 Host 为准）。S·镜像：数据归 Host（插件状态），需要“窗口缓存镜像”（Host 经事件流推送、窗口同步回答缓存）或把界面改成异步，单独设计，放进对应的小批（插件那批），不混进 1a。
- R：主进程发请求、界面用本地存储里的数据回执。Host 要这些数据得经窗口往返一次，不是普通的“接一个接口”；先标出来，不排期。
- C-后台：换窗口时不能断、网页和手机也要用，计入要 Host 做的（终端优先级低）。C-两段式：窗口保留处理者做界面动作，数据那一半调 Host，仅承担窗口半段的通道不计入 Host 工作，其余计入。C-窗口本地：路径来自用户在本窗口的选择，客户端模式下照常注册，不计入。C-专项设计：安全边界，先读 docs/product-rules/input-handoff.md，方案出来前不动。

合同一侧（`hostChannelContract.ts`、`host-delegation.ts`、客户端模式预取、Host 通用路由的登记表 `hostIpcEntries/`）的通道名全部静态解析：解析不出任何一个时脚本直接失败，不会生成本清单。插件同步镜像按 `host-ghost-mirrors.ts` 的 `HOST_GHOST_MIRROR_REQUIREMENTS` 计入合同：只有它要求的读写通道都已在上述合同里，才算客户端模式由 Host 回答。

## 归属规则

按顺序匹配，先中先得；通道名或注册模块（`apps/desktop/src/main` 下的路径）命中即算。
1. B 规则直接定类。
2. 处理函数给 `event.returnValue` 赋值的同步通道判 S：命中 W 规则、领域为设置与偏好、账号与凭据或未登记前缀的为 S·本地，其余为 S·镜像。
3. 限定调用类型的规则只匹配对应类型；legacy、W、R、C 规则直接定类（C 规则带细分）。
4. A 规则只标领域；处理函数及其调用的两层桌面源码函数（含参数默认值，不含被调函数里的嵌套回调）若用到下面的窗口 API，改判 C-两段式。
5. 没有命中任何规则：用到窗口 API 判 C-两段式，否则判 A（默认）。

| 归属 | 原因 | 通道名 | 注册模块 |
|---|---|---|---|
| legacy | 裸桥 cindyMakeMerge 未被窗口使用。历史操作直接调用 actUpstreamMerge；该业务函数仍有使用者。 见 apps/desktop/src/main/cindy-make/historyRuntime.ts:735。 | `invoke:^app:cindy-make-merge$` | — |
| legacy | 同名 main 函数是处理器的被调方。没有其他生产入口调用这个 preload 方法。 见 apps/desktop/src/main/bootstrap-electron.ts:9005。 | `invoke:^app:prepare-cindy-make-workspace$` | — |
| legacy | 设置写函数只有该处理器调用。查询、启动构建和同步使用各自的桥。 见 apps/desktop/src/main/cindy-make/settingsStore.ts:36。 | `invoke:^app:set-cindy-make-sync-latest-before-build$` | — |
| legacy | 界面选择目录后调用 libraryRelocate。libraryBind 是独立旧桥；保留底层目录绑定与数据迁移。 见 apps/desktop/src/renderer/features/plugin/GhostLibrarySection.tsx:76。 | `invoke:^ghosts:library-bind$` | — |
| legacy | GhostPluginPage 放弃预览用 discard，撤审另有 cancel-review。MCP 的 cancel 直接调 community.cancelContribution，不经过这个桌面 IPC。保留该服务。 见 apps/desktop/src/main/mcp-integrations/ghost.ts:2124、apps/desktop/src/renderer/features/plugin/GhostPluginPage.tsx:2005。 | `invoke:^plugin-contributions:cancel$` | — |
| legacy | 预载公开 transferId 取消；窗口有发布、状态及确认流程。未见调用该取消桥；保留取消执行者。 见 apps/desktop/src/main/plugin-publisher/registerIpc.ts:62。 | `invoke:^plugin-publisher:cancel$` | — |
| legacy | 旧来宾任务已退役；处理器固定返回 UNSUPPORTED_CAPABILITY。白名单仍含通道，仅保留协议兼容。 见 apps/desktop/src/main/maker-ipc/retiredBotDelegationIpc.ts:7。 | `invoke:^maker:bot-delegation:cancel$` | — |
| legacy | chatServer.refreshProfile 的预载存在；生产群界面调 thread、reply 等方法。刷新处理函数调用 chat.refreshProfile，未找到外部 IPC 发起点。 见 apps/desktop/src/main/maker-ipc/chatServer.ts:3007。 | `invoke:^maker:chat-server:refreshProfile$` | — |
| legacy | 云设置同名方法发送 set-enabled。管理服务撤销时直接调用 manager.bindRevoke，二者都不使用此 IPC。保留底层撤销。 见 apps/desktop/src/renderer/features/cloud-settings/cloudImTarget.ts:141、apps/desktop/src/main/host-settings/managementBots.ts:159。 | `invoke:^maker:hook-control:bind-revoke$` | — |
| legacy | 预载的布尔查询无消费者。读取目录的 list 有真实设置页调用，不能把整个 SSH 家族一起改归属。 见 apps/desktop/src/main/remote-ssh/ssh-host-prefs-store.ts:77、apps/desktop/src/renderer/components/new-chat/AddRemoteProjectDialog.tsx:162。 | `invoke:^maker:remote-ssh:has-any-auto-connect-host$` | — |
| legacy | 未见窗口调 updateWorkerStatus 桥。编排服务和 MCP 直接用 store 写成员状态；保留其写路径。 见 apps/desktop/src/main/maker-ipc/orcaTeamService.ts:1715、apps/host/src/agent/orca-mcp.ts:313。 | `invoke:^local-db:orca-workflows:update-worker-status$` | — |
| C-设备互联（两半已接通） | 轮询删除回执发给原设备，MCP 和窗口两端均有远端调用；接收器读对应删除回执。 见 apps/desktop/src/main/mcp-integrations/sessionStatusRemote.ts:181、apps/mobile/src/device-link/DeviceLinkContext.tsx:2703、apps/host/src/device-link.ts:1288、apps/host/src/main.ts:5181。 | `invoke:^local-db:sessions:delete-status:v1$` | — |
| C-设备互联（两半已接通） | 设备端注册并转给 Host HTTP 处理器。手机有实际写入，桌面同名展示方法写本机 messages。 见 apps/desktop/src/renderer/features/model-groups/remoteModelGroups.ts:534、apps/mobile/src/session/hostModelGroups.ts:805、apps/host/src/device-link.ts:1417、apps/host/src/service.mjs:426。 | `invoke:^model-groups:route-note$` | — |
| C-设备互联（两半已接通） | 远端 transport 有该方法；MCP 直接走 endTeam。共享处理器由 Host 编排注册器装入设备路由；本机停止协作走 disableOrca。 见 apps/host/src/agent/orca-mcp.ts:128、apps/host/src/device-link.ts:1065、apps/host/src/agent/orca.ts:857、apps/desktop/src/main/maker-ipc/orcaTeamUiHandlers.ts:350、apps/host/src/main.ts:5261。 | `invoke:^maker:team:end$` | — |
| C-设备互联（两半已接通） | Host 已注册此名称，未找到产品端按此名称发起请求；手机 listWorkers 使用另一条 local-db 路由。底层成员查询有实际调用。 见 apps/host/src/device-link.ts:1065、apps/host/src/agent/orca.ts:857、apps/desktop/src/main/maker-ipc/orcaTeamUiHandlers.ts:323、apps/host/src/main.ts:5261。 | `invoke:^maker:worker:list$` | — |
| C-设备互联（两半已接通） | 窗口核对空名单的活动团队时走 Host 合同，设备互联也使用同一个编排 store。 见 apps/host/src/assembly/orca-worker-index.ts、apps/host/src/agent/orca.ts:909。 | `invoke:^local-db:orca-workflows:get-by-lead$` | — |
| C-设备互联（两半已接通） | 编排桥向控制设备发请求；Host 在同账号上下文将请求交给当前 orca 实例。 见 apps/host/src/device-link.ts:1082、apps/host/src/main.ts:1430、apps/host/src/agent/orca.ts:951。 | `invoke:^maker:orca:remote-worker:bridge$` | — |
| C-设备互联（两半已接通） | 成员设备接收同账号控制端的目录请求，查询本机模型；不支持的目标由执行端明确拒绝。 见 apps/desktop/src/main/maker-ipc/orcaRemoteWorkers.ts、apps/host/src/device-link.ts、apps/host/src/agent/session-handoff.ts。 | `invoke:^maker:orca:remote-worker:models$` | — |
| C-设备互联（两半已接通） | 设备能力探测由目标设备处理，正式 Host 提供 receiver.caps。 见 apps/host/src/device-link.ts:1141、apps/host/src/device-link.ts:1148、apps/host/src/main.ts:5262。 | `invoke:^maker:orca:remote-worker:caps$` | — |
| C-设备互联（两半已接通） | 结束运行时向成员设备释放；Host receiver 处理 release。 见 apps/host/src/device-link.ts:1145、apps/host/src/device-link.ts:1148、apps/host/src/main.ts:5262。 | `invoke:^maker:orca:remote-worker:release$` | — |
| C-设备互联（两半已接通） | Desktop 唯一的 idleWorker 动作传 done，实际发 acknowledge-done。手机不传 done，实际发 idle。Host 装配共享控制处理器；main 与 MCP 还直接使用 idleWorker 服务。 见 apps/desktop/src/renderer/features/cc-agent/hooks/useOrcaWorkerSelection.ts:271、apps/host/src/agent/orca.ts:892、apps/desktop/src/main/maker-ipc/orcaWorkerControlHandlers.ts:45、apps/host/src/device-link.ts:1065、apps/host/src/main.ts:5261。 | `invoke:^maker:worker:idle$` | — |
| C-设备互联（两半已接通） | 控制设备经设备互联向成员设备读模型；Host receiver 由 createHostRemoteWorker 装配，本机窗口不按此名称调用。 见 apps/desktop/src/main/maker-ipc/orcaRemoteWorkerHost.ts:293、apps/host/src/agent/orca-remote-worker.ts:40、apps/host/src/device-link.ts:1191、apps/host/src/main.ts:5633。 | `invoke:^maker:orca:remote-worker:models$` | — |
| C-设备互联（两半已接通） | 控制设备经设备互联向成员设备开 Worker；Host receiver 由 createHostRemoteWorker 装配，本机窗口不按此名称调用。 见 apps/desktop/src/main/maker-ipc/orcaRemoteWorkerHost.ts:293、apps/host/src/agent/orca-remote-worker.ts:40、apps/host/src/device-link.ts:1191、apps/host/src/main.ts:5633。 | `invoke:^maker:orca:remote-worker:open$` | — |
| C-设备互联（两半已接通） | 控制设备经设备互联向成员设备归档 Worker；Host receiver 由 createHostRemoteWorker 装配，本机窗口不按此名称调用。 见 apps/desktop/src/main/maker-ipc/orcaRemoteWorkerHost.ts:293、apps/host/src/agent/orca-remote-worker.ts:40、apps/host/src/device-link.ts:1191、apps/host/src/main.ts:5633。 | `invoke:^maker:orca:remote-worker:archive$` | — |
| C-设备互联（两半已接通） | 远端资源只由另一台设备经 deviceLink.invoke 调用；Host 用同账号设备上下文和资源访问校验后交给 RemoteResourceRegistry。 见 apps/desktop/src/renderer/features/plugin/remotePluginManagementClient.ts:55、apps/desktop/src/preload/remoteReadBridge.ts:9、apps/host/src/device-link.ts:482。 | `invoke:^maker:remote-resources:manifest$` | — |
| C-设备互联（两半已接通） | 远端资源只由另一台设备经 deviceLink.invoke 调用；Host 用同账号设备上下文和资源访问校验后交给 RemoteResourceRegistry。 见 apps/desktop/src/renderer/features/plugin/remotePluginManagementClient.ts:55、apps/desktop/src/preload/remoteReadBridge.ts:9、apps/host/src/device-link.ts:482。 | `invoke:^maker:remote-resources:list$` | — |
| C-设备互联（两半已接通） | 远端资源只由另一台设备经 deviceLink.invoke 调用；Host 用同账号设备上下文和资源访问校验后交给 RemoteResourceRegistry。 见 apps/desktop/src/renderer/features/plugin/remotePluginManagementClient.ts:55、apps/desktop/src/preload/remoteReadBridge.ts:9、apps/host/src/device-link.ts:482。 | `invoke:^maker:remote-resources:get$` | — |
| C-设备互联（两半已接通） | 远端资源只由另一台设备经 deviceLink.invoke 调用；Host 用同账号设备上下文和资源访问校验后交给 RemoteResourceRegistry。 见 apps/desktop/src/renderer/features/plugin/remotePluginManagementClient.ts:55、apps/desktop/src/preload/remoteReadBridge.ts:9、apps/host/src/device-link.ts:482。 | `invoke:^maker:remote-resources:invoke$` | — |
| C-设备互联（两半已接通） | 手机和远端窗口读历史走设备互联；Host 先核同账号历史访问，再用共享历史处理器读取。 见 packages/device-link/src/allowlist.ts:63、apps/host/src/device-link.ts:597。 | `invoke:^local-db:history:messages$` | — |
| C-设备互联（两半已接通） | 本机历史视图不调此名称（makerChatStore 本机分支不发请求），只有远端会话视图经设备互联上报展开组；Host 写入当前调用的 historyView 状态。 见 apps/desktop/src/renderer/lib/makerChatStore.ts:11762、apps/mobile/src/device-link/historyViewCapability.ts:6、apps/host/src/device-link.ts:1979。 | `invoke:^local-db:messages:view-intent$` | — |
| C-设备互联（两半已接通） | 远端新任务草稿读目标设备默认值，均经 deviceLink.invoke；Host 校验 agentKind 后读 Host 默认值。 见 apps/desktop/src/renderer/features/cc-agent/useRemoteDraftDefaults.ts:109、apps/host/src/device-link.ts:724。 | `invoke:^maker:get-new-maker-defaults$` | — |
| C-设备互联（两半已接通） | 远端草稿写回目标设备偏好，均经 deviceLink.invoke；Host 在持有期拒写并在写后核当前账号。 见 apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx:1498、apps/host/src/device-link.ts:1280。 | `invoke:^maker:apply-new-maker-draft-pref$` | — |
| C-设备互联（两半已接通） | 远端草稿写回目标设备工作树偏好，均经 deviceLink.invoke；Host 在持有期拒写并在写后核当前账号。 见 apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx:5146、apps/host/src/device-link.ts:1287。 | `invoke:^maker:apply-new-maker-worktree-pref$` | — |
| C-设备互联（两半已接通） | 设备协商交接版本与本机接收能力（apps/host/src/device-link.ts:447） | `invoke:^maker:companion-cloud:caps$` | — |
| C-设备互联（两半已接通） | 当前主力按可选 botId 列出实际可接收的目标（apps/host/src/agent/companion-runtime.ts:932） | `invoke:^maker:companion-cloud:targets$` | — |
| C-设备互联（两半已接通） | 当前主力按伙伴、目标及忙时策略执行交接（apps/host/src/agent/companion-runtime.ts:933） | `invoke:^maker:companion-cloud:hand-over$` | — |
| C-设备互联（两半已接通） | 当前主力按 botId 刷写源伙伴副本（apps/host/src/agent/companion-runtime.ts:937） | `invoke:^maker:companion-cloud:flush$` | — |
| C-设备互联（两半已接通） | 设备端按 sessionKey 读取当前账号的草稿和修订（apps/host/src/device-link.ts:727） | `invoke:^maker:composer-draft:get$` | — |
| W | 窗口草稿与默认项归窗口，Host 默认值只经显式 apply 更新 | `^maker:sync-new-maker-draft$` | — |
| W | 当前可信窗口的浏览器标签与桌面窗口目录 | `^maker:at-context:list$` | — |
| W | 可信窗口按账号和端点读写对话展示缓存 | `^maker:chat:display-cache$` | — |
| C-两段式（窗口半段） | 窗口一次领取桌面收到的安装文件路径，检查与安装另走插件通道 | `^ghosts:take-pending-install$` | — |
| W | 窗口读取本机外观设置，并向本机窗口广播当前外观 | `^appearance-settings:get$` | — |
| W | 客户端登记窗口启动服务并跳过本机引擎检查，引擎就绪由 Host 管理 | `^check-environment$` | — |
| W | 窗口读取 Desktop 存量迁移执行进程的阶段和进度 | `^legacy-migration:get-state$` | — |
| W | 窗口刷新选中的本机主题，与桌面主题目录监视共用刷新器 | `^local-themes:list$` | — |
| W | 可信窗口发出就绪信号，由桌面启动编排接收 | `^app:ready-for-bot$` | — |
| W | 可信窗口按白名单解密本机凭据，不给 Host 第二个读取原始秘密的入口 | `^safe-storage-read$` | — |
| C-两段式（窗口半段） | 窗口读取实际执行设置迁移的向导状态，进度由同一服务送回发起窗口 | `^setup-migration:state$` | — |
| W | 可信主窗在重载前后存取一次导航意图；唯一变更是本窗口的 WeakMap，不触及 Host 和共享存储 | `^setup-migration:reload-resume$` | — |
| W | 客户端仅在窗口进程记录用户并返回就绪，启动流程无需额外的 Host 握手 | `^local-db:ensure-ready$` | — |
| C-设备互联（两半已接通） | 远端调用由 Host 的 device-link 注册并执行 | <code>^maker:(session:handoff&#124;session-in-turn&#124;machine:status&#124;model-catalog:read)$</code> | — |
| legacy | 旧版任务转向入口留作兼容，窗口现用 input:steer | `^maker:steer$` | — |
| legacy | 预留的 MetaAgent 入口固定返回错误 | `^maker:run$` | — |
| legacy | 旧的桌面自定义项查询保留兼容 | `^maker:list-customizations$` | — |
| legacy | 旧的窗口导出入口保留本地保存对话框 | `^maker:export-session-html$` | — |
| legacy | 旧工作区扫描入口保留在 Desktop | <code>^workspace:scan-(at-resources&#124;slash-commands)$</code> | — |
| legacy | Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁 | <code>invoke:^app:(cancel-cindy-make-source&#124;cancel-cindy-make-task&#124;cindy-make-contribution&#124;cindy-make-history&#124;cindy-make-history-action&#124;cindy-make-history-build&#124;cindy-make-history-cancel-build&#124;cindy-make-personal-remote&#124;cindy-make-sync&#124;cindy-make-test&#124;cindy-versions-action&#124;cindy-versions-state&#124;get-cindy-make-settings&#124;get-cindy-make-source-status&#124;get-cindy-make-state&#124;manage-cindy-make-task&#124;open-cindy-make-source-dir&#124;open-cindy-make-tools-dir&#124;start-cindy-make-task)$</code> | — |
| legacy | 预载桥无窗口调用：instance-claim 固定以 CLOUD_SETTINGS_ADMISSION_CLOSED 拒绝，instance-capacity 只读云端实例数（cloud-settings-client/onboarding.ts:129-134）；窗口用 instance-access、instance-list 等其余桥 | <code>invoke:^cloud-settings-client:instance-(claim&#124;capacity)$</code> | — |
| legacy | 预载桥无窗口调用，处理器只调云端接口、不写本机：set-anonymity 发 PATCH 作者设置（plugin-contributions/api.ts:182），delete-my-review 发 DELETE 评价（plugin-market/api.ts:283） | <code>invoke:^(plugin-contributions:set-anonymity&#124;plugin-market:delete-my-review)$</code> | — |
| B | 独立窗口的外壳状态：只读本窗口内存中的代次与目标，或标记本窗口渲染、呈现就绪（resource-usage-window/controller.ts），不写数据 | <code>invoke:^(cloud-login-window:(state&#124;presented)&#124;device-terminal:(state&#124;ready&#124;presented))$</code> | — |
| W | 窗口确认存量迁移对话框，只解开本进程等待中的迁移或清空阶段，与 get-state 同属桌面启动状态 | `invoke:^legacy-migration:confirm$` | — |
| W | 启动页读取 Desktop 打开本机库时自身瘦身作业的内存进度；Host 不跑这项作业 | `invoke:^local-db:maintenance:startup-progress$` | — |
| W | 外观设置页把主题另存为 ~/.cindy/themes 下的新文件（原子写、不覆盖已有文件）；主题目录只由桌面加载，Host 不读 | `invoke:^local-themes:write$` | — |
| W | 添加 SSH 主机时按窗口填写的用户、主机名与公钥路径拼出安装命令，不读写本机或 Host 状态；客户端模式也由本机窗口注册 | `invoke:^maker:remote-ssh:build-install-cmd-inline$` | — |
| C-两段式（窗口半段） | 窗口在访达／资源管理器打开对话或伙伴工作目录；客户端模式只注册 open，目录的读取、选择与重置已由 Host 合同承担 | <code>invoke:^(dialogue&#124;buddy)-workspace:open$</code> | — |
| C-窗口本地 | 用户在本窗口拖入或打开的本机文件：只做 stat 判断类型，或按敏感路径黑名单只读预览表格，与 read-file-bytes 同一读取方式 | <code>invoke:^(local-db:session-share:classify-path&#124;read-spreadsheet-preview)$</code> | — |
| B | 窗口标注和邮件预览通过可信的桌面图片读取入口取得字节 | `^media:read-image-bytes$` | — |
| B | 插件 UI 提示的稍后状态随桌面进程退出清空 | `^ghosts:defer-ui-prompt$` | — |
| B | 窗口外壳、窗口布局与多窗口 | <code>^(window[-:]&#124;window$&#124;win:&#124;titlebar&#124;fullscreen&#124;toggle-fullscreen&#124;get-fullscreen-state&#124;get-window-maximized-state&#124;find-in-page&#124;page-zoom&#124;theme:&#124;app-menu:&#124;app-locale:&#124;startup-gate&#124;maker:secondary-window:&#124;maker:open-session-in-new-window&#124;maker:session-drag-preview&#124;maker:sidebar-tab-drag-preview&#124;maker:sidebar-tab-window&#124;sidebar-tab-window&#124;maker:rsb-window&#124;rsb-window&#124;resource-usage-window&#124;agent-island&#124;menubar)</code> | <code>^(sidebar-tab-window&#124;sidebarWindowExpansionIpc&#124;right-sidebar-window&#124;resource-usage-window&#124;agent-island&#124;menubar&#124;windowMaximizedStateIpc)&#92;b</code> |
| B | 窗口快捷键的本机注册、设置与通知 | <code>^app-shortcuts:(set-override&#124;clear-override&#124;reset-all)$</code> | — |
| B | 窗口登录前读取统计同意和协议状态 | `^analytics:settings-get$` | — |
| A | 统计同意与协议交互留在窗口，Host 需承接账号库的撤销和上报基线 | <code>^analytics:(settings-set-enabled&#124;settings-reset-enabled&#124;consent-accept&#124;legal-terms-accept)$</code> | — |
| B | 识别本机窗口的设备，登录前后都可读 | `^get-device-id$` | — |
| C-两段式（窗口做界面动作，数据调 Host） | 远程设置导航的设备请求来自后台，实际跳转在窗口 | `^maker:settings:navigate$` | — |
| B | 原生对话框、剪贴板、系统外壳与通知 | <code>^(dialog:&#124;show-open-directory-dialog&#124;clipboard:&#124;shell:&#124;open-with:&#124;notification:&#124;media:copy-(png-)?to-clipboard&#124;media:open-with-default-app&#124;media:save-as&#124;chat-attachment:save-as&#124;login-item:&#124;accessibility-support&#124;worktree:open-multibox-ui$)</code> | <code>^(notificationService&#124;appBadgeService&#124;login-item-ipc&#124;accessibility-support-ipc)&#92;b</code> |
| B | 本机屏幕截取、录制、远程桌面与本机隐私权限 | <code>^(region-screenshot&#124;recording-preview&#124;recording-audio&#124;remote-desktop&#124;away-guard&#124;local-network:)</code> | <code>^(region-screenshot&#124;remote-desktop&#124;remote-desktop-viewer&#124;local-network)&#92;b</code> |
| B | 图形能力，由窗口替 Agent 执行（平台 RPC） | <code>^(maker:computer&#124;browser-backend&#124;rsb-browser-bridge&#124;rsb-native-popup)</code> | <code>^(rsb-browser-bridge)&#92;b</code> |
| W | 窗口持有的新任务偏好，Host 经平台连接按需读取，无连接时用内置默认值 | `^desktop:cc-prefs-changed$` | — |
| B | 本机输入设备与语音 | <code>^(voice-input&#124;voice-conversation&#124;xbox-gamepad&#124;worklouder-codex&#124;codex-micro-guard&#124;app-shortcuts:set-recording)</code> | <code>^(voice-input&#124;voice-conversation&#124;xbox-gamepad&#124;worklouder-codex)&#92;b</code> |
| B | Windows 托盘额度面板：只属于面板窗口自身的事件（就绪、绘制、尺寸与收起），只有发出事件的那个面板窗口能收到 | `^quota-tray:` | <code>^quota-overview&#92;/windowsPanel&#92;b</code> |
| B | 桌面安装包自身：更新、版本、日志与诊断 | <code>^(update-(?!relaunch:)&#124;get-app-version&#124;get-app-display-version-info&#124;get-os-release&#124;release-notes:&#124;app:get-arm64-translation&#124;app:open-logs-dir&#124;crash-diagnosis&#124;log-upload&#124;performance-trace&#124;renderer:log&#124;dev:&#124;cc:set-debug-net&#124;deep-link:)</code> | <code>^(updateService&#124;crash-diagnosis&#124;log-upload&#124;performance-trace)&#92;b</code> |
| B | 过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端。远控派发的安全边界待专项设计 | `^device-link:invoke$` | — |
| A | Desktop 入口过渡期保留；客户端模式下缺 Host 鉴权转发（委托模式下 Desktop 清空本地 accessToken，请求不带 Authorization，返回 401），待 Host 代发 | <code>^device-link:cloud-computer-(entry&#124;list&#124;power&#124;reconnect)$</code> | — |
| B | 过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端 | `^device-link:` | — |
| C-专项设计（安全边界） | 安全边界待专项设计：用户填写的值只交给宿主执行（input-handoff）；方案出来前不动 | `^input-handoff:` | — |
| C-后台 | 终端 PTY：换窗口时不能断，网页和手机也要用（优先级低，放后面批次） | `^terminal:` | — |
| B | 文件浏览的远端文件缓存与目录监视：缓存只由桌面写，监视绑定发起窗口，设备分支随 Desktop；客户端模式下照常注册，SSH 请求不受理 | <code>^maker:file-browser:(fetch-remote&#124;cache-put&#124;read-cached&#124;start-watch&#124;stop-watch)$</code> | — |
| C-后台 | 任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时 | <code>^(maker:file-browser&#124;maker:chat-file&#124;maker:chat-folder&#124;maker:html-preview&#124;maker:search:&#124;file-browser:remote-op$)</code> | — |
| C-窗口本地 | 用户在本窗口选择或拖入的本机文件、本机进程监视：窗口直接处理，客户端模式下照常注册 | <code>^(fs:&#124;read-file-bytes&#124;read-file-for-attachment&#124;peek-file-header&#124;text-file:&#124;file:thumbnail&#124;process-monitor:(?:subscribe&#124;unsubscribe)$)</code> | <code>^fsBrowse&#92;b</code> |
| C-两段式（窗口做界面动作，数据调 Host） | 弹出系统选择框后写入后台数据：选择在窗口，结果归后台 | <code>(^&#124;:)(choose&#124;pick)([A-Z-]&#124;$)</code> | — |
| C-两段式（窗口做界面动作，数据调 Host） | 在访达／资源管理器或系统浏览器里打开后台持有的内容 | <code>(:&#124;-)(open-dir&#124;reveal)$&#124;:open-[a-z-]*-dir(ectory)?$&#124;^billing:open-</code> | — |
| R | 主进程向界面要数据的回执协议：数据在界面本地存储，Host 要用需经窗口往返，先不排期 | <code>(^&#124;:)(host-ready&#124;host-reply&#124;host-changed)$&#124;^app-preferences:reply$</code> | — |
| W | 窗口本地设置：窗口直接读写同一份 profile 文件，不经 Host | `^sidebar-settings:` | — |
| A | 升级与交接（归交接任务：它留在原工作区的升级流程） | `^update-relaunch:` | — |
| A | Agent 浏览器：客户端模式下归 Host 的浏览器运行时（窗口再开一个会争用同一个 Chrome 用户目录） | `^maker:browser:` | — |
| W | 窗口斜杠命令目录与界面动作 | <code>^maker:(list-desktop-commands&#124;execute-desktop-command&#124;desktop-command-triggered)$</code> | — |
| A | 任务、消息与输入队列 | <code>^(local-db:(sessions&#124;messages&#124;history&#124;session-share&#124;session-import&#124;right-sidebar-tabs&#124;recent-workdirs&#124;subagent-runs&#124;conversations&#124;task-tags&#124;project-aliases&#124;ensure-ready&#124;maintenance)&#124;maker:(session&#124;input&#124;send&#124;steer&#124;create-session&#124;close-session&#124;abort-session&#124;fork&#124;rewind&#124;compact&#124;message&#124;get-session&#124;navigate-session&#124;side-chat&#124;goal&#124;turn-change&#124;persist-turn&#124;working-status&#124;any-session&#124;export-session&#124;generate-title&#124;regenerate-title&#124;auto-title&#124;predict-prompt&#124;switch-session-agent&#124;write-plan-file&#124;images&#124;get-context&#124;set-))</code> | — |
| A | 自动化 | `^maker:schedule` | — |
| A | Orca | <code>^(maker:(orca&#124;worker&#124;team&#124;mark-orca&#124;sync-worker)&#124;local-db:orca)</code> | — |
| A | 伙伴与 IM | <code>^(maker:(bot&#124;companion&#124;im-)&#124;local-db:bots&#124;binding:&#124;botImConnection&#124;telegramBot&#124;wechatBot&#124;feishuBot&#124;discordBot&#124;dingtalkBot&#124;wecomBot&#124;wecomGroupNotification&#124;desktop:cc-prefs&#124;companion-import)</code> | <code>^(im&#124;bot-import)&#92;b</code> |
| C-两段式（两半已接通） | Desktop 完成窗口启动并调用 Host 的 /api/auth/refresh，账号权威在 Host；两半已接通，不再执行一次 initialize | `^auth:initialize$` | — |
| A | 账号与凭据 | <code>^(auth:&#124;safe-storage&#124;builtin-api-key&#124;plugin-oauth&#124;maker:(api-key&#124;claude-oauth&#124;xai-oauth&#124;auth:&#124;subscription))</code> | — |
| A | 供应商与模型 | <code>^(maker:(provider&#124;model&#124;usage&#124;local-model&#124;llamacpp&#124;sync-provider&#124;auxiliary-model&#124;subagent-model&#124;claude-session-route)&#124;provider-group&#124;provider-share&#124;model-favorites&#124;model-access)</code> | — |
| A | 插件、技能与 MCP | <code>^(ghosts:&#124;ghost-pipe&#124;forge-oidc&#124;maker:(plugins&#124;plugin-setup&#124;mcp&#124;runtime-plugins&#124;pi-packages)&#124;plugin-market&#124;plugin-publisher&#124;plugin-contributions&#124;skillhub)</code> | — |
| A | 设备互联与远程执行 | <code>^(device-link&#124;direct-link&#124;agent-net-rtc&#124;file-peer&#124;shared-task&#124;self-hosted-relay&#124;local-agent&#124;maker:(remote-resources&#124;shared-task&#124;remote-ssh&#124;provider-share))</code> | — |
| A | git 与工作树 | <code>^(git-context&#124;git-review&#124;worktree&#124;remote-precreated-worktree&#124;maker:git-safety)</code> | — |
| A | 记忆、学习与钩子 | <code>^(maker:(memory&#124;maker-memory&#124;hook-control)&#124;learn:)</code> | — |
| A | 附件与媒体库 | <code>^(chat-attachment&#124;cindy-media&#124;image-cache&#124;media:)</code> | — |
| A | 设置与偏好 | <code>^(sidebar-settings&#124;app-shortcuts&#124;appearance-settings&#124;layout:&#124;analytics&#124;database-size-warning&#124;app-preferences&#124;local-themes&#124;profile:&#124;projects-root&#124;maker:[a-z-]*settings)</code> | — |
| A | Cindy Make | <code>^app:(.*cindy-make&#124;cindy-versions)</code> | — |

窗口 API：Electron 导出 `dialog`、`shell`、`clipboard`、`Menu`、`MenuItem`、`screen`、`desktopCapturer`、`Notification`、`globalShortcut`、`systemPreferences`、`nativeTheme`、`Tray`、`TouchBar`、`BrowserView`、`WebContentsView`、`powerSaveBlocker`、`nativeImage`、`autoUpdater`；成员 `BrowserWindow.fromWebContents`、`BrowserWindow.getFocusedWindow`、`BrowserWindow.fromId`、`BrowserWindow.fromBrowserView`、`app.focus`、`app.dock`、`app.setBadgeCount`、`app.relaunch`、`app.quit`、`app.exit`、`app.setLoginItemSettings`、`app.getLoginItemSettings`、`app.show`、`app.hide`、`app.setAsDefaultProtocolClient`、`app.getFileIcon`；以及 `new BrowserWindow`。不计入：发送方校验（`src/main/security/`，客户端模式下由 Host 令牌鉴权），以及发给某个窗口的推送（`webContents.fromId`、`event.sender`，客户端模式下推送走 Host 事件流）。

## 全部通道

“调用次数”取自调用计数报告（默认 `docs/host/evidence/channel-usage-mock-tour.json`）。“客户端模式下”只填窗口类：对照客户端模式快照（默认 `docs/host/evidence/channel-usage-client-login.json`，取在登录页，登录后才注册的处理者不在其中）与普通模式快照，客户端快照里没有、普通模式快照里有，就是该在窗口本地处理却没有注册的通道；快照之后客户端分支（`registerMakerIpcsAfterSplash` 的 `if (hostClientMode)` 分支）新调用的注册函数从源码读出，记为“源码判定”。

| 通道 | 类型 | 归属 | 客户端模式下 | 调用次数 | 注册文件 |
|---|---|---|---|---:|---|
| `accessibility-support:get-sync` | event | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 2 | `accessibility-support-ipc.ts` |
| `agent-island:completion-action` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `agent-island/service.ts` |
| `agent-island:consume-entry-alert` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `agent-island/service.ts` |
| `agent-island:get-display-options` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 1 | `agent-island/service.ts` |
| `agent-island:get-live-activity-support` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 2 | `agent-island/service.ts` |
| `agent-island:preview-sound` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `agent-island/service.ts` |
| `agent-island:select-sound-file` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `agent-island/service.ts` |
| `agent-island:set-companion-chats` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 2 | `agent-island/service.ts` |
| `agent-island:set-display-target` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 1 | `agent-island/service.ts` |
| `agent-island:set-enabled` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 1 | `agent-island/service.ts` |
| `agent-island:set-live-activity` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 1 | `agent-island/service.ts` |
| `agent-island:set-mascot-skin` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 1 | `agent-island/service.ts` |
| `agent-island:set-remote-sessions` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 1 | `agent-island/service.ts` |
| `agent-island:set-sidebar-visibility` | invoke | B（窗口外壳、窗口布局与多窗口） | 两次快照都未注册（按需注册或未走到） | 0 | `agent-island/service.ts` |
| `agent-island:set-sound-settings` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 1 | `agent-island/service.ts` |
| `agent-island:set-subtle-reminders` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 1 | `agent-island/service.ts` |
| `agent-island:set-visible-session` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 72 | `agent-island/service.ts` |
| `agent-island:task-activity` | invoke | B（窗口外壳、窗口布局与多窗口） | 两次快照都未注册（按需注册或未走到） | 0 | `agent-island/service.ts` |
| `agent-net-rtc:host:event` | invoke | A（设备互联与远程执行） | — | 0 | `device-link/directLink.ts` |
| `agent-net-rtc:host:traffic` | invoke | A（设备互联与远程执行） | — | 0 | `device-link/directLink.ts` |
| `analytics:consent-accept` | invoke | A（统计同意与协议交互留在窗口，Host 需承接账号库的撤销和上报基线） | — | 0 | `analyticsSettingsService.ts` |
| `analytics:legal-terms-accept` | invoke | A（统计同意与协议交互留在窗口，Host 需承接账号库的撤销和上报基线） | — | 0 | `analyticsSettingsService.ts` |
| `analytics:settings-get` | invoke | B（窗口登录前读取统计同意和协议状态） | 窗口本地照常处理 | 2 | `analyticsSettingsService.ts` |
| `analytics:settings-reset-enabled` | invoke | A（统计同意与协议交互留在窗口，Host 需承接账号库的撤销和上报基线） | — | 0 | `analyticsSettingsService.ts` |
| `analytics:settings-set-enabled` | invoke | A（统计同意与协议交互留在窗口，Host 需承接账号库的撤销和上报基线） | — | 0 | `analyticsSettingsService.ts` |
| `app-locale:get-preferred-system-locale-sync` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 3 | `bootstrap-electron.ts` |
| `app-locale:preference` | invoke | B（窗口外壳、窗口布局与多窗口） | 两次快照都未注册（按需注册或未走到） | 0 | `display-language-preference.ts` |
| `app-locale:set-classical-style` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 1 | `bootstrap-electron.ts` |
| `app-menu:set-locale` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 3 | `bootstrap-electron.ts` |
| `app-preferences:reply` | event | R（主进程向界面要数据的回执协议：数据在界面本地存储，Host 要用需经窗口往返，先不排期） | — | 0 | `app-settings/preferences.ts` |
| `app-shortcuts:clear-override` | invoke | B（窗口快捷键的本机注册、设置与通知） | 窗口本地照常处理 | 0 | `app-shortcuts/index.ts` |
| `app-shortcuts:get` | event | 同步·本地（窗口读 profile：界面设置与首帧提示）（同步通道·界面设置：窗口本地读同一份 profile 文件） | 窗口本地照常处理 | 1 | `app-shortcuts/index.ts` |
| `app-shortcuts:reset-all` | invoke | B（窗口快捷键的本机注册、设置与通知） | 窗口本地照常处理 | 0 | `app-shortcuts/index.ts` |
| `app-shortcuts:set-override` | invoke | B（窗口快捷键的本机注册、设置与通知） | 窗口本地照常处理 | 0 | `app-shortcuts/index.ts` |
| `app-shortcuts:set-recording` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `app-shortcuts/index.ts` |
| `app:cancel-cindy-make-source` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:cancel-cindy-make-task` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:cindy-make-contribution` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:cindy-make-history` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:cindy-make-history-action` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:cindy-make-history-build` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:cindy-make-history-cancel-build` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:cindy-make-history-open-build` | invoke | C-两段式（窗口做界面动作，数据调 Host）（Cindy Make，但处理函数用到窗口 API：shell；窗口做界面动作，数据那一半调 Host） | — | 0 | `bootstrap-electron.ts` |
| `app:cindy-make-merge` | invoke | legacy（裸桥 cindyMakeMerge 未被窗口使用。历史操作直接调用 actUpstreamMerge；该业务函数仍有使用者。 见 apps/desktop/src/main/cindy-make/historyRuntime.ts:735。） | — | 0 | `bootstrap-electron.ts` |
| `app:cindy-make-personal-remote` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:cindy-make-sync` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:cindy-make-test` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:cindy-versions-action` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:cindy-versions-state` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:get-arm64-translation` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 2 | `bootstrap-electron.ts` |
| `app:get-cindy-make-settings` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:get-cindy-make-source-status` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:get-cindy-make-state` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 1 | `bootstrap-electron.ts` |
| `app:manage-cindy-make-task` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:open-cindy-make-source-dir` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:open-cindy-make-tools-dir` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `app:open-logs-dir` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `app:open-subagent-runs-dir` | invoke | C-两段式（窗口做界面动作，数据调 Host）（在访达／资源管理器或系统浏览器里打开后台持有的内容） | — | 0 | `bootstrap-electron.ts` |
| `app:prepare-cindy-make-workspace` | invoke | legacy（同名 main 函数是处理器的被调方。没有其他生产入口调用这个 preload 方法。 见 apps/desktop/src/main/bootstrap-electron.ts:9005。） | — | 0 | `bootstrap-electron.ts` |
| `app:ready-for-bot` | invoke | W（可信窗口发出就绪信号，由桌面启动编排接收） | 窗口本地照常处理 | 1 | `bootstrap-electron.ts` |
| `app:set-cindy-make-sync-latest-before-build` | invoke | legacy（设置写函数只有该处理器调用。查询、启动构建和同步使用各自的桥。 见 apps/desktop/src/main/cindy-make/settingsStore.ts:36。） | — | 0 | `bootstrap-electron.ts` |
| `app:start-cindy-make-task` | invoke | legacy（Cindy Make 已下线：packages/maker-shared/src/cindyMakeFeature.ts 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁） | — | 0 | `bootstrap-electron.ts` |
| `appearance-settings:ensure-wallpaper-image` | invoke | A（设置与偏好） | — | 0 | `appearance-settings-ipc.ts` |
| `appearance-settings:ensure-wallpaper-video` | invoke | A（设置与偏好） | — | 0 | `appearance-settings-ipc.ts` |
| `appearance-settings:get` | invoke | W（窗口读取本机外观设置，并向本机窗口广播当前外观） | 窗口本地照常处理 | 1 | `appearance-settings-ipc.ts` |
| `appearance-settings:get-sync` | event | 同步·本地（窗口读 profile：界面设置与首帧提示）（同步通道·界面设置：窗口本地读同一份 profile 文件） | 窗口本地照常处理 | 3 | `appearance-settings-ipc.ts` |
| `appearance-settings:import-wallpaper` | invoke | C-两段式（窗口做界面动作，数据调 Host）（设置与偏好，但处理函数用到窗口 API：BrowserWindow.fromWebContents；窗口做界面动作，数据那一半调 Host） | — | 0 | `appearance-settings-ipc.ts` |
| `appearance-settings:plugin-font` | invoke | C-两段式（窗口做界面动作，数据调 Host）（设置与偏好，但处理函数用到窗口 API：BrowserWindow.fromWebContents；窗口做界面动作，数据那一半调 Host） | — | 0 | `appearance-settings-ipc.ts` |
| `appearance-settings:remove-wallpaper` | invoke | A（设置与偏好） | — | 0 | `appearance-settings-ipc.ts` |
| `appearance-settings:reset` | invoke | contract | — | 0 | `appearance-settings-ipc.ts` |
| `appearance-settings:reset-fields` | invoke | C-两段式（窗口做界面动作，数据调 Host）（设置与偏好，但处理函数用到窗口 API：app.dock、nativeTheme；窗口做界面动作，数据那一半调 Host） | — | 0 | `appearance-settings-ipc.ts` |
| `appearance-settings:select-theme` | invoke | C-两段式（窗口做界面动作，数据调 Host）（设置与偏好，但处理函数用到窗口 API：app.dock、nativeTheme；窗口做界面动作，数据那一半调 Host） | — | 0 | `appearance-settings-ipc.ts` |
| `appearance-settings:set-patch` | invoke | contract | — | 0 | `appearance-settings-ipc.ts` |
| `appearance-settings:wallpaper-playlist` | invoke | C-两段式（窗口做界面动作，数据调 Host）（设置与偏好，但处理函数用到窗口 API：BrowserWindow.fromWebContents、dialog；窗口做界面动作，数据那一半调 Host） | — | 0 | `appearance-settings-ipc.ts` |
| `auth:account-deletion:clear-receipt` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:account-deletion:confirm` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:account-deletion:consume-restored-notice` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:account-deletion:get-availability` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:account-deletion:get-status` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:account-deletion:request-challenge` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:accounts:begin-add` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `auth:accounts:cancel-add` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `auth:accounts:list` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `auth:accounts:switch` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `auth:accounts:sync` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `auth:contact-change:cancel` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:contact-change:confirm` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:contact-change:get-availability` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:contact-change:request-current-code` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:contact-change:request-new-code` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:contact-change:verify-current-code` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:dispatch-login-action` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `auth:enter-local` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:exit-local` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:get-captcha-challenge-url` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `auth:get-login-state` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `auth:has-persisted-session-hint-sync` | event | 同步·本地（窗口读 profile：界面设置与首帧提示）（同步通道·账号提示：只读 profile 里的首帧提示（事件流连上之前就要回答），登录状态仍以 Host 为准） | 窗口本地照常处理 | 4 | `orgSplashCache.ts` |
| `auth:initialize` | invoke | C-两段式（两半已接通）（Desktop 完成窗口启动并调用 Host 的 /api/auth/refresh，账号权威在 Host；两半已接通，不再执行一次 initialize） | — | 2 | `bootstrap-electron.ts` |
| `auth:logout` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `auth:qr-handoff:create` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:qr-handoff:decide` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:qr-handoff:state` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `auth:refresh` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `away-guard:get-state` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 2 | `remote-desktop/awayGuardService.ts` |
| `away-guard:preview` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/awayGuardService.ts` |
| `away-guard:set-delay` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/awayGuardService.ts` |
| `away-guard:set-enabled` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/awayGuardService.ts` |
| `billing:cancel-current-subscription` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:cancel-plan-change` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:cancel-refund-request` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:cancel-tax-invoice` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:cancel-topup` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:confirm-plan-change` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:create-gift-card-order` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:create-refund-request` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:create-subscription` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:create-tax-invoice` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:create-topup` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:get-balance` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:get-catalog` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:get-credit-usage` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:get-current-subscription` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:get-gift-card-purchase-policy` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:get-order` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:list-orders` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:list-payment-history` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:list-purchased-gift-cards` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:open-payment-redirect` | invoke | C-两段式（窗口做界面动作，数据调 Host）（在访达／资源管理器或系统浏览器里打开后台持有的内容） | — | 0 | `billing/index.ts` |
| `billing:open-subscription-portal` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:preview-gift-card` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:quote-plan-change` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:redeem-gift-card` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:refresh-plan-change` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:refresh-subscription-purchase` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:refresh-topup` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:resume-current-subscription` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:retry-topup` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:reveal-purchased-gift-card` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `billing:send-purchased-gift-card-email` | invoke | contract | — | 0 | `billing/index.ts` 等 2 个文件 |
| `binding:list-attached` | invoke | contract | — | 4 | `im/index.ts` 等 2 个文件 |
| `binding:resolve-session` | invoke | contract | — | 15 | `im/index.ts` 等 2 个文件 |
| `binding:revoke` | invoke | contract | — | 0 | `im/index.ts` 等 2 个文件 |
| `botImConnection:add` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImConnectionRuntime.ts` |
| `botImConnection:adopt` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImPersonalAdoption.ts` |
| `botImConnection:archive-lane` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImConnectionRuntime.ts` |
| `botImConnection:feishu-registration-begin` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImFeishuRegistrationIpc.ts` |
| `botImConnection:feishu-registration-cancel` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImFeishuRegistrationIpc.ts` |
| `botImConnection:get-imessage-config` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImConnectionRuntime.ts` |
| `botImConnection:list` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImConnectionRuntime.ts` |
| `botImConnection:list-adoptable` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImPersonalAdoption.ts` |
| `botImConnection:list-discord-channels` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImConnectionRuntime.ts` |
| `botImConnection:list-groups` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImConnectionRuntime.ts` |
| `botImConnection:list-lanes` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImConnectionRuntime.ts` |
| `botImConnection:remove` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImConnectionRuntime.ts` |
| `botImConnection:reset-lane` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImConnectionRuntime.ts` |
| `botImConnection:set-discord-channel-access` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImConnectionRuntime.ts` |
| `botImConnection:set-group-activation` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImConnectionRuntime.ts` |
| `botImConnection:update-imessage-config` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImConnectionRuntime.ts` |
| `botImConnection:wecom-registration-begin` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImWecomRegistrationIpc.ts` |
| `botImConnection:wecom-registration-cancel` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/botImWecomRegistrationIpc.ts` |
| `browser-backend:get-health` | invoke | contract | — | 1 | `mcp-integrations/browser.desktop.ts` |
| `browser-backend:get-state` | invoke | contract | — | 1 | `mcp-integrations/browser.desktop.ts` |
| `browser-backend:open-extension-store` | invoke | contract | — | 0 | `mcp-integrations/browser.desktop.ts` |
| `browser-backend:probe-source-read` | invoke | contract | — | 0 | `mcp-integrations/browser.desktop.ts` |
| `browser-backend:recover` | invoke | contract | — | 0 | `mcp-integrations/browser.desktop.ts` |
| `browser-backend:reset` | invoke | contract | — | 0 | `mcp-integrations/browser.desktop.ts` |
| `browser-backend:set-kind` | invoke | contract | — | 0 | `mcp-integrations/browser.desktop.ts` |
| `browser-backend:set-use-real-profile` | invoke | contract | — | 0 | `mcp-integrations/browser.desktop.ts` |
| `buddy-workspace:choose` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `buddy-workspace:get` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `buddy-workspace:open` | invoke | C-两段式（窗口半段）（窗口在访达／资源管理器打开对话或伙伴工作目录；客户端模式只注册 open，目录的读取、选择与重置已由 Host 合同承担） | 两次快照都未注册（按需注册或未走到） | 0 | `bootstrap-electron.ts` |
| `buddy-workspace:reset` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `builtin-api-key-has` | invoke | contract | — | 0 | `host-settings/managementCalls.ts` 等 2 个文件 |
| `builtin-api-key-remove` | invoke | contract | — | 0 | `host-settings/managementCalls.ts` 等 2 个文件 |
| `builtin-api-key-store` | invoke | contract | — | 0 | `host-settings/managementCalls.ts` 等 2 个文件 |
| `cc:set-debug-net` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 1 | `bootstrap-electron.ts` |
| `chat-attachment:cleanup` | invoke | A（附件与媒体库） | — | 0 | `bootstrap-electron.ts` |
| `chat-attachment:save-as` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `chat-attachment:stage` | invoke | A（附件与媒体库） | — | 0 | `bootstrap-electron.ts` |
| `check-environment` | invoke | W（客户端登记窗口启动服务并跳过本机引擎检查，引擎就绪由 Host 管理） | 窗口本地照常处理 | 1 | `bootstrap-electron.ts` |
| `cindy-files:open` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cindy-files/register.ts` |
| `cindy-media:chat-attachments-clear` | invoke | C-两段式（窗口做界面动作，数据调 Host）（附件与媒体库，但处理函数用到窗口 API：BrowserWindow.fromWebContents；窗口做界面动作，数据那一半调 Host） | — | 0 | `bootstrap-electron.ts` |
| `cindy-media:chat-attachments-open-dir` | invoke | C-两段式（窗口做界面动作，数据调 Host）（在访达／资源管理器或系统浏览器里打开后台持有的内容） | — | 0 | `bootstrap-electron.ts` |
| `cindy-media:legacy-images-clear` | invoke | C-两段式（窗口做界面动作，数据调 Host）（附件与媒体库，但处理函数用到窗口 API：BrowserWindow.fromWebContents；窗口做界面动作，数据那一半调 Host） | — | 0 | `bootstrap-electron.ts` |
| `cindy-media:legacy-images-open-dir` | invoke | C-两段式（窗口做界面动作，数据调 Host）（在访达／资源管理器或系统浏览器里打开后台持有的内容） | — | 0 | `bootstrap-electron.ts` |
| `cindy-media:report-draft-urls` | event | A（附件与媒体库） | — | 0 | `bootstrap-electron.ts` |
| `cindy-media:storage-cleanup` | invoke | A（附件与媒体库） | — | 0 | `bootstrap-electron.ts` |
| `cindy-media:storage-reconcile` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `cindy-media:storage-scan` | invoke | A（附件与媒体库） | — | 0 | `bootstrap-electron.ts` |
| `cindy-media:storage-stats` | invoke | contract | — | 1 | `bootstrap-electron.ts` |
| `client-endpoints:get-sync` | event | 同步·本地（窗口读 profile：界面设置与首帧提示）（同步通道·界面设置：窗口本地读同一份 profile 文件） | 窗口本地照常处理 | 1 | `clientEndpointsService.ts` |
| `clipboard:copy-text` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `cloud-login-window:close` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-login-window:dispatch` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-login-window:end` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-login-window:open` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-login-window:poll` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-login-window:presented` | invoke | B（独立窗口的外壳状态：只读本窗口内存中的代次与目标，或标记本窗口渲染、呈现就绪（resource-usage-window/controller.ts），不写数据） | 两次快照都未注册（按需注册或未走到） | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-login-window:ready` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-login-window:start` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-login-window:state` | invoke | B（独立窗口的外壳状态：只读本窗口内存中的代次与目标，或标记本窗口渲染、呈现就绪（resource-usage-window/controller.ts），不写数据） | 两次快照都未注册（按需注册或未走到） | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:cancel-authorizations` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:close` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:instance-access` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:instance-capacity` | invoke | legacy（预载桥无窗口调用：instance-claim 固定以 CLOUD_SETTINGS_ADMISSION_CLOSED 拒绝，instance-capacity 只读云端实例数（cloud-settings-client/onboarding.ts:129-134）；窗口用 instance-access、instance-list 等其余桥） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:instance-claim` | invoke | legacy（预载桥无窗口调用：instance-claim 固定以 CLOUD_SETTINGS_ADMISSION_CLOSED 拒绝，instance-capacity 只读云端实例数（cloud-settings-client/onboarding.ts:129-134）；窗口用 instance-access、instance-list 等其余桥） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:instance-initialize` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:instance-list` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:instance-login-close` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:instance-login-dispatch` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:instance-login-poll` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:instance-login-start` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:instance-policy` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:instance-power` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:instance-read` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:instance-upgrade` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:manage` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:open` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:read` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:receipt` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `cloud-settings-client:save` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cloud-settings-client/runtime.ts` |
| `codex-micro-guard:get-state` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `worklouder-codex/index.ts` |
| `codex-micro-guard:recover` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `worklouder-codex/index.ts` |
| `codex-micro-guard:set-enabled` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `worklouder-codex/index.ts` |
| `companion-import` | invoke | C-两段式（窗口做界面动作，数据调 Host）（伙伴与 IM，但处理函数用到窗口 API：BrowserWindow.fromWebContents、dialog、shell；窗口做界面动作，数据那一半调 Host） | — | 1 | `bot-import/registration.ts` |
| `companion-wallpapers:delete-entry` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `appearance-settings-ipc.ts` |
| `companion-wallpapers:get` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `appearance-settings-ipc.ts` |
| `companion-wallpapers:get-sync` | event | 同步·本地（窗口读 profile：界面设置与首帧提示）（同步通道·界面设置：窗口本地读同一份 profile 文件） | 两次快照都未注册（按需注册或未走到） | 0 | `appearance-settings-ipc.ts` |
| `companion-wallpapers:import-wallpaper` | invoke | C-两段式（窗口做界面动作，数据调 Host）（未登记前缀，但处理函数用到窗口 API：BrowserWindow.fromWebContents；窗口做界面动作，数据那一半调 Host） | — | 0 | `appearance-settings-ipc.ts` |
| `companion-wallpapers:remove-wallpaper` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `appearance-settings-ipc.ts` |
| `companion-wallpapers:reset` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `appearance-settings-ipc.ts` |
| `companion-wallpapers:set-patch` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `appearance-settings-ipc.ts` |
| `crash-diagnosis:dismiss` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `crash-diagnosis.ts` |
| `crash-diagnosis:get` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 1 | `crash-diagnosis.ts` |
| `crash-diagnosis:prepare` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `crash-diagnosis.ts` |
| `create-project-from-task:chooseParent` | invoke | C-两段式（窗口做界面动作，数据调 Host）（弹出系统选择框后写入后台数据：选择在窗口，结果归后台） | — | 0 | `bootstrap-electron.ts` |
| `create-project-from-task:create` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `bootstrap-electron.ts` |
| `create-project-from-task:prepare` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `database-size-warning:get-settings` | invoke | contract | — | 3 | `bootstrap-electron.ts` |
| `database-size-warning:get-status` | invoke | contract | — | 2 | `bootstrap-electron.ts` |
| `database-size-warning:measure` | invoke | contract | — | 1 | `bootstrap-electron.ts` |
| `database-size-warning:reset-settings` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `database-size-warning:set-settings` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `deep-link:take-pending` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 1 | `bootstrap-electron.ts` |
| `desktop-cmd:run` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `commands/remoteCmdIpc.ts` |
| `desktop:cc-prefs-changed` | event | W（窗口持有的新任务偏好，Host 经平台连接按需读取，无连接时用内置默认值） | 窗口本地照常处理 | 4 | `im/index.ts` 等 2 个文件 |
| `desktop:remote-outbox:list` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/composerDraftSync.ts` |
| `desktop:remote-outbox:remove` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/composerDraftSync.ts` |
| `desktop:remote-outbox:remove-session` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/composerDraftSync.ts` |
| `desktop:remote-outbox:upsert` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/composerDraftSync.ts` |
| `dev:embedding:status` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `ipc/dev/embedding.ts` |
| `dev:embedding:test-embed` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `ipc/dev/embedding.ts` |
| `dev:sqlite-vec:status` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `localDb/ipc/dev/sqliteVec.ts` |
| `device-link:close-link` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:cloud-computer-entry` | invoke | contract | — | 0 | `device-link/ipc.ts` 等 2 个文件 |
| `device-link:cloud-computer-host-update` | invoke | contract | — | 0 | `device-link/ipc.ts` 等 2 个文件 |
| `device-link:cloud-computer-host-update-status` | invoke | contract | — | 0 | `device-link/ipc.ts` 等 2 个文件 |
| `device-link:cloud-computer-list` | invoke | contract | — | 0 | `device-link/ipc.ts` 等 2 个文件 |
| `device-link:cloud-computer-power` | invoke | contract | — | 0 | `device-link/ipc.ts` 等 2 个文件 |
| `device-link:cloud-computer-reconnect` | invoke | contract | — | 0 | `device-link/ipc.ts` 等 2 个文件 |
| `device-link:confirm-skill-mutation` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:delete-device` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:disconnect-all` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:get-peer-links` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:get-state` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 20 | `device-link/ipc.ts` |
| `device-link:invoke` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端。远控派发的安全边界待专项设计） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:list-devices` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 33 | `device-link/ipc.ts` |
| `device-link:mirror-cache:clear` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:mirror-cache:messages:get` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:mirror-cache:messages:put` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:mirror-cache:plugin-icons:get` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/ipc.ts` |
| `device-link:mirror-cache:plugin-icons:put` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/ipc.ts` |
| `device-link:mirror-cache:session-list:get` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:mirror-cache:session-list:put` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:offline-inbox-intents:clear-device` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/ipc.ts` |
| `device-link:offline-inbox-intents:list` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/ipc.ts` |
| `device-link:offline-inbox-intents:remove` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/ipc.ts` |
| `device-link:offline-inbox-intents:upsert` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/ipc.ts` |
| `device-link:open-link` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:pick-plugin-package` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:plugin-settings:answer-directory` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:plugin-settings:answer-model-picker` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:plugin-settings:close` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:plugin-settings:open` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:rejoin` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/ipc.ts` |
| `device-link:remote-control-consent:answer` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/remoteControlConsentPrompt.ts` |
| `device-link:rename-device` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:replace-device-identity` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/ipc.ts` |
| `device-link:restore` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:revoke` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:set-device-control-enabled` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:set-enabled` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:set-keep-awake` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:set-peer-path-preference` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/ipc.ts` |
| `device-link:set-remote-terminal-enabled` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/ipc.ts` |
| `device-link:topic-subscribe` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:topic-unsubscribe` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 窗口本地照常处理 | 0 | `device-link/ipc.ts` |
| `device-link:wol:get-status` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/ipc.ts` |
| `device-link:wol:remote-power-device` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/ipc.ts` |
| `device-link:wol:set-remote-power-enabled` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/ipc.ts` |
| `device-link:wol:set-trusted-proxy` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/ipc.ts` |
| `device-link:wol:wake-device` | invoke | B（过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端） | 两次快照都未注册（按需注册或未走到） | 0 | `device-link/ipc.ts` |
| `device-terminal:open` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `device-terminal-window/windows.ts` |
| `device-terminal:presented` | invoke | B（独立窗口的外壳状态：只读本窗口内存中的代次与目标，或标记本窗口渲染、呈现就绪（resource-usage-window/controller.ts），不写数据） | 两次快照都未注册（按需注册或未走到） | 0 | `device-terminal-window/windows.ts` |
| `device-terminal:ready` | invoke | B（独立窗口的外壳状态：只读本窗口内存中的代次与目标，或标记本窗口渲染、呈现就绪（resource-usage-window/controller.ts），不写数据） | 两次快照都未注册（按需注册或未走到） | 0 | `device-terminal-window/windows.ts` |
| `device-terminal:resize` | event | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `device-terminal-window/windows.ts` |
| `device-terminal:start` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `device-terminal-window/windows.ts` |
| `device-terminal:state` | invoke | B（独立窗口的外壳状态：只读本窗口内存中的代次与目标，或标记本窗口渲染、呈现就绪（resource-usage-window/controller.ts），不写数据） | 两次快照都未注册（按需注册或未走到） | 0 | `device-terminal-window/windows.ts` |
| `device-terminal:write` | event | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `device-terminal-window/windows.ts` |
| `dialog:authorize-recent-writable-directory` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `dialog:show-open-directory` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `dialog:show-open-file` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `dialog:show-open-resource` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `dialogue-workspace:choose` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `dialogue-workspace:get` | invoke | contract | — | 1 | `bootstrap-electron.ts` |
| `dialogue-workspace:open` | invoke | C-两段式（窗口半段）（窗口在访达／资源管理器打开对话或伙伴工作目录；客户端模式只注册 open，目录的读取、选择与重置已由 Host 合同承担） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `dialogue-workspace:reset` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `dingtalkBot:clear` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/dingtalk/index.ts` |
| `dingtalkBot:get-state` | invoke | A（伙伴与 IM） | — | 1 | `packages/lizi-im/src/dingtalk/index.ts` |
| `dingtalkBot:reconnect` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/dingtalk/index.ts` |
| `dingtalkBot:save` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/dingtalk/index.ts` |
| `direct-link:host:event` | invoke | A（设备互联与远程执行） | — | 0 | `device-link/directLink.ts` |
| `direct-link:host:register` | invoke | A（设备互联与远程执行） | — | 0 | `device-link/directLink.ts` |
| `direct-link:host:traffic` | invoke | A（设备互联与远程执行） | — | 0 | `device-link/directLink.ts` |
| `discordBot:check-session-auth` | invoke | A（伙伴与 IM） | — | 0 | `im/discord/sessionAuth.ts` |
| `discordBot:disconnect` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/discord/index.ts` |
| `discordBot:get-channel-access` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/discord/index.ts` |
| `discordBot:get-status` | invoke | contract | — | 1 | `packages/lizi-im/src/discord/index.ts` |
| `discordBot:list-channels` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/discord/index.ts` |
| `discordBot:reconnect` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/discord/index.ts` |
| `discordBot:set-channel-access` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/discord/index.ts` |
| `discordBot:set-config` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/discord/index.ts` |
| `discordBot:set-lifecycle-announcement` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/discord/index.ts` |
| `feishuBot:clear` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/feishu/ipc.ts` |
| `feishuBot:get-state` | invoke | contract | — | 2 | `packages/lizi-im/src/feishu/ipc.ts` |
| `feishuBot:reconnect` | invoke | A（伙伴与 IM） | — | 0 | `im/index.ts` |
| `feishuBot:registration-begin` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/feishu/ipc.ts` |
| `feishuBot:registration-cancel` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/feishu/ipc.ts` |
| `feishuBot:save` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/feishu/ipc.ts` |
| `feishuBot:set-lifecycle-announcement` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/feishu/ipc.ts` |
| `file-browser:remote-op` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/device-op.ts` |
| `file-peer:host:closed` | invoke | A（设备互联与远程执行） | — | 0 | `device-link/filePeer.ts` |
| `file-peer:host:invoke` | invoke | A（设备互联与远程执行） | — | 0 | `device-link/filePeer.ts` |
| `file-peer:host:read` | invoke | A（设备互联与远程执行） | — | 0 | `device-link/filePeer.ts` |
| `file-peer:host:register` | invoke | A（设备互联与远程执行） | — | 0 | `device-link/filePeer.ts` |
| `file-peer:host:reply` | invoke | A（设备互联与远程执行） | — | 0 | `device-link/filePeer.ts` |
| `file-peer:host:traffic` | invoke | A（设备互联与远程执行） | — | 0 | `device-link/filePeer.ts` |
| `file-peer:host:write` | invoke | A（设备互联与远程执行） | — | 0 | `device-link/filePeer.ts` |
| `file:system-preview` | invoke | C-两段式（窗口做界面动作，数据调 Host）（未登记前缀，但处理函数用到窗口 API：BrowserWindow.fromWebContents；窗口做界面动作，数据那一半调 Host） | — | 0 | `bootstrap-electron.ts` |
| `file:thumbnail` | invoke | C-窗口本地（用户在本窗口选择或拖入的本机文件、本机进程监视：窗口直接处理，客户端模式下照常注册） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `find-in-page:start` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `find-in-page:stop` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `forge-oidc-install:resolve-confirm` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `fs:list-dir` | invoke | C-窗口本地（用户在本窗口选择或拖入的本机文件、本机进程监视：窗口直接处理，客户端模式下照常注册） | 窗口本地照常处理 | 0 | `fsBrowse/ipc.ts` |
| `fs:mkdir-p` | invoke | C-窗口本地（用户在本窗口选择或拖入的本机文件、本机进程监视：窗口直接处理，客户端模式下照常注册） | 窗口本地照常处理 | 0 | `fsBrowse/ipc.ts` |
| `fs:resolve-path` | invoke | C-窗口本地（用户在本窗口选择或拖入的本机文件、本机进程监视：窗口直接处理，客户端模式下照常注册） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `fs:resolve-path-batch` | invoke | C-窗口本地（用户在本窗口选择或拖入的本机文件、本机进程监视：窗口直接处理，客户端模式下照常注册） | 窗口本地照常处理 | 1 | `bootstrap-electron.ts` |
| `fs:stat-path` | invoke | C-窗口本地（用户在本窗口选择或拖入的本机文件、本机进程监视：窗口直接处理，客户端模式下照常注册） | 窗口本地照常处理 | 0 | `fsBrowse/ipc.ts` |
| `get-app-display-version-info` | event | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 1 | `bootstrap-electron.ts` |
| `get-app-version` | event | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 1 | `bootstrap-electron.ts` |
| `get-device-id` | invoke | B（识别本机窗口的设备，登录前后都可读） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `get-fullscreen-state` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 10 | `bootstrap-electron.ts` |
| `get-os-release` | event | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 1 | `bootstrap-electron.ts` |
| `get-window-maximized-state` | invoke | B（窗口外壳、窗口布局与多窗口） | 两次快照都未注册（按需注册或未走到） | 0 | `windowMaximizedStateIpc.ts` |
| `ghost-page:cancel-model-picker` | event | B（单个窗口内的插件页面 IPC（webContents.ipc）） | 注册在插件页面的 webContents.ipc 上，主进程快照不覆盖 | 0 | `cindy-brain/ghostPageModelPicker.ts` |
| `ghost-page:pick-model` | invoke | B（单个窗口内的插件页面 IPC（webContents.ipc）） | 注册在插件页面的 webContents.ipc 上，主进程快照不覆盖 | 0 | `cindy-brain/ghostPageModelPicker.ts` |
| `ghost-pipe:ping` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghost-pipe:send` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:acknowledge-retirement` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:acquire-panel-slot` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/ghostPanelGuestRegistry.ts` |
| `ghosts:activate-browser` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:background-tasks:list` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `ghosts:background-tasks:reveal` | invoke | C-两段式（窗口做界面动作，数据调 Host）（在访达／资源管理器或系统浏览器里打开后台持有的内容） | — | 0 | `maker-ipc/register.ts` |
| `ghosts:builtin-status` | event | 同步·数据归 Host（需窗口缓存镜像）（同步通道·插件、技能与 MCP：数据归 Host，需窗口缓存镜像（Host 经事件流推送，窗口同步回答缓存）或改界面为异步，放进对应小批单独设计） | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:card:action` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:card:get` | invoke | contract | — | 0 | `cindy-brain/index.ts` |
| `ghosts:card:get-remote` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:card:list-by-session` | invoke | contract | — | 13 | `cindy-brain/index.ts` |
| `ghosts:card:pending-snapshot` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:card:remote-mail-attachment` | invoke | C-两段式（窗口做界面动作，数据调 Host）（插件、技能与 MCP，但处理函数用到窗口 API：dialog；窗口做界面动作，数据那一半调 Host） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:card:report-height` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:clear-unread` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:composer-list` | invoke | contract | — | 0 | `cindy-brain/index.ts` |
| `ghosts:confirm:resolve` | invoke | contract | — | 0 | `cindy-brain/index.ts` |
| `ghosts:control-points:candidates` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:control-points:get` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:defer-ui-prompt` | invoke | B（插件 UI 提示的稍后状态随桌面进程退出清空） | 窗口本地照常处理 | 0 | `cindy-brain/index.ts` |
| `ghosts:dev-runtime` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:errand-prefs` | event | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:errand-prefs:set` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:event-sources` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:export` | invoke | C-两段式（窗口做界面动作，数据调 Host）（插件、技能与 MCP，但处理函数用到窗口 API：BrowserWindow.fromWebContents、dialog；窗口做界面动作，数据那一半调 Host） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:file-opener:get` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:file-opener:set` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:form:resolve` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:github-release` | invoke | C-两段式（窗口做界面动作，数据调 Host）（插件、技能与 MCP，但处理函数用到窗口 API：BrowserWindow.getFocusedWindow；窗口做界面动作，数据那一半调 Host） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:handoff-delete` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:handoff-folder` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:handoff-list` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:inspect` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:install` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:install-consent:resolve` | invoke | contract | — | 0 | `cindy-brain/index.ts` |
| `ghosts:install-github-release` | invoke | C-两段式（窗口做界面动作，数据调 Host）（插件、技能与 MCP，但处理函数用到窗口 API：BrowserWindow.getFocusedWindow；窗口做界面动作，数据那一半调 Host） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:legacy-recovery-status` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:library-bind` | invoke | legacy（界面选择目录后调用 libraryRelocate。libraryBind 是独立旧桥；保留底层目录绑定与数据迁移。 见 apps/desktop/src/renderer/features/plugin/GhostLibrarySection.tsx:76。） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:library-delete` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:library-overview` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:library-pick-location` | invoke | C-两段式（窗口做界面动作，数据调 Host）（插件、技能与 MCP，但处理函数用到窗口 API：BrowserWindow.fromWebContents、dialog；窗口做界面动作，数据那一半调 Host） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:library-reattach-legacy` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:library-relocate` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:library-revert-default` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:library-unbind` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:list` | event | contract | — | 5 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:mail-preview` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:mark-used` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:model-picker:resolve` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:models:list` | invoke | contract | — | 4 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:open-retirement` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:pick-file` | invoke | C-两段式（窗口做界面动作，数据调 Host）（弹出系统选择框后写入后台数据：选择在窗口，结果归后台） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:readme` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:recent-usage` | event | contract | — | 2 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:recommendations` | event | contract | — | 8 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:record-view-activation` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:release-panel-slot` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/ghostPanelGuestRegistry.ts` |
| `ghosts:reload` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:request-task-approval` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:request-ui-approval` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:resolve-panel-media` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:restore-builtin` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:retry-legacy-recovery` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:reusable-accounts` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:reuse-account` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:runtime-states` | invoke | contract | — | 0 | `cindy-brain/index.ts` |
| `ghosts:session-focused` | event | contract | — | 32 | `cindy-brain/sessionFocusIpc.ts` 等 2 个文件 |
| `ghosts:set-enabled` | invoke | contract | — | 0 | `cindy-brain/index.ts` |
| `ghosts:setup-status` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:start-task:route` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:take-pending-install` | invoke | C-两段式（窗口半段）（窗口一次领取桌面收到的安装文件路径，检查与安装另走插件通道） | 窗口本地照常处理 | 1 | `cindy-brain/index.ts` |
| `ghosts:task-archive-status` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:ui-prompts` | invoke | contract | — | 19 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:uninstall` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:unread` | event | 同步·数据归 Host（需窗口缓存镜像）（同步通道·插件、技能与 MCP：数据归 Host，需窗口缓存镜像（Host 经事件流推送，窗口同步回答缓存）或改界面为异步，放进对应小批单独设计） | — | 1 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:update` | invoke | A（插件、技能与 MCP） | — | 0 | `cindy-brain/index.ts` |
| `ghosts:usage-clear` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-usage/ipc.ts` |
| `ghosts:usage-history` | invoke | contract | — | 0 | `plugin-usage/ipc.ts` 等 2 个文件 |
| `ghosts:usage-history-summary` | invoke | contract | — | 0 | `plugin-usage/ipc.ts` 等 2 个文件 |
| `ghosts:usage-summary` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-usage/ipc.ts` |
| `ghosts:workdir-prefs` | event | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:workdir-prefs` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `ghosts:workdir-prefs:set` | invoke | contract | — | 0 | `cindy-brain/index.ts` 等 2 个文件 |
| `git-context:find-linked-worktree` | invoke | contract | — | 17 | `git-context/ipc.ts` 等 2 个文件 |
| `git-context:get` | invoke | contract | — | 0 | `git-context/ipc.ts` 等 2 个文件 |
| `git-context:get-for-session` | invoke | contract | — | 19 | `git-context/ipc.ts` 等 2 个文件 |
| `git-context:get-for-ssh-draft` | invoke | A（git 与工作树） | — | 0 | `git-context/ipc.ts` |
| `git-context:github-app:access` | invoke | contract | — | 0 | `git-context/githubSetupIpc.ts` 等 2 个文件 |
| `git-context:github-app:connect` | invoke | contract | — | 0 | `git-context/githubSetupIpc.ts` 等 2 个文件 |
| `git-context:github-app:disconnect` | invoke | contract | — | 0 | `git-context/githubSetupIpc.ts` 等 2 个文件 |
| `git-context:github-app:install` | invoke | contract | — | 0 | `git-context/githubSetupIpc.ts` 等 2 个文件 |
| `git-context:github-app:status` | invoke | contract | — | 0 | `git-context/githubSetupIpc.ts` 等 2 个文件 |
| `git-context:github-item:resolve` | invoke | contract | — | 0 | `git-context/ipc.ts` 等 2 个文件 |
| `git-context:github-read` | invoke | contract | — | 0 | `git-context/ipc.ts` 等 2 个文件 |
| `git-context:github-setup:cancel` | invoke | contract | — | 0 | `git-context/githubSetupIpc.ts` 等 2 个文件 |
| `git-context:github-setup:connection` | invoke | contract | — | 0 | `git-context/githubSetupIpc.ts` 等 2 个文件 |
| `git-context:github-setup:start` | invoke | contract | — | 0 | `git-context/githubSetupIpc.ts` 等 2 个文件 |
| `git-context:github-setup:status` | invoke | contract | — | 0 | `git-context/githubSetupIpc.ts` 等 2 个文件 |
| `git-context:github-star:add` | invoke | contract | — | 0 | `git-context/githubSetupIpc.ts` 等 2 个文件 |
| `git-context:github-star:check` | invoke | contract | — | 0 | `git-context/githubSetupIpc.ts` 等 2 个文件 |
| `git-context:mr-status` | invoke | contract | — | 0 | `git-context/ipc.ts` 等 2 个文件 |
| `git-context:pr-refs:list` | invoke | contract | — | 14 | `git-context/ipc.ts` 等 2 个文件 |
| `git-context:pr-refs:list-all` | invoke | contract | — | 3 | `git-context/ipc.ts` 等 2 个文件 |
| `git-context:pr-refs:manage` | invoke | contract | — | 0 | `git-context/ipc.ts` 等 2 个文件 |
| `git-context:pr-status` | invoke | contract | — | 0 | `git-context/ipc.ts` 等 2 个文件 |
| `git-context:unwatch` | invoke | contract | — | 0 | `git-context/ipc.ts` 等 2 个文件 |
| `git-context:watch` | invoke | contract | — | 0 | `git-context/ipc.ts` 等 2 个文件 |
| `git-review:branch-diff` | invoke | contract | — | 0 | `git-review/ipc.ts` 等 2 个文件 |
| `git-review:commit` | invoke | A（git 与工作树） | — | 0 | `git-review/ipc.ts` |
| `git-review:commit-diff` | invoke | contract | — | 0 | `git-review/ipc.ts` 等 2 个文件 |
| `git-review:commits` | invoke | contract | — | 0 | `git-review/ipc.ts` 等 2 个文件 |
| `git-review:discard-all` | invoke | A（git 与工作树） | — | 0 | `git-review/ipc.ts` |
| `git-review:discard-file` | invoke | A（git 与工作树） | — | 0 | `git-review/ipc.ts` |
| `git-review:discard-hunk` | invoke | A（git 与工作树） | — | 0 | `git-review/ipc.ts` |
| `git-review:file-diff` | invoke | contract | — | 0 | `git-review/ipc.ts` 等 2 个文件 |
| `git-review:get` | invoke | contract | — | 0 | `git-review/ipc.ts` 等 2 个文件 |
| `git-review:image-preview` | invoke | contract | — | 0 | `git-review/ipc.ts` 等 2 个文件 |
| `git-review:markdown-preview` | invoke | contract | — | 0 | `git-review/ipc.ts` 等 2 个文件 |
| `git-review:open-file` | invoke | C-两段式（窗口做界面动作，数据调 Host）（git 与工作树，但处理函数用到窗口 API：shell；窗口做界面动作，数据那一半调 Host） | — | 0 | `git-review/ipc.ts` |
| `git-review:open-target` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `git-review:push` | invoke | A（git 与工作树） | — | 0 | `git-review/ipc.ts` |
| `git-review:remote-op` | invoke | A（git 与工作树） | — | 0 | `git-review/device-op.ts` |
| `git-review:stage-all` | invoke | A（git 与工作树） | — | 0 | `git-review/ipc.ts` |
| `git-review:stage-file` | invoke | A（git 与工作树） | — | 0 | `git-review/ipc.ts` |
| `git-review:stage-hunk` | invoke | A（git 与工作树） | — | 0 | `git-review/ipc.ts` |
| `git-review:summary` | invoke | contract | — | 0 | `git-review/ipc.ts` 等 2 个文件 |
| `git-review:unstage-all` | invoke | A（git 与工作树） | — | 0 | `git-review/ipc.ts` |
| `git-review:unstage-file` | invoke | A（git 与工作树） | — | 0 | `git-review/ipc.ts` |
| `git-review:unstage-hunk` | invoke | A（git 与工作树） | — | 0 | `git-review/ipc.ts` |
| `host-client:observe` | event | client | — | 2 | `bootstrap-electron.ts` |
| `host-client:retry` | event | client | — | 0 | `bootstrap-electron.ts` |
| `imPersonalChannel:get` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/personalChannelIpc.ts` |
| `imPersonalChannel:set-companion` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/personalChannelIpc.ts` |
| `imPersonalChannel:set-project` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/personalChannelIpc.ts` |
| `image-cache:cleanup-files` | invoke | A（附件与媒体库） | — | 0 | `bootstrap-electron.ts` |
| `image-cache:cleanup-session` | invoke | A（附件与媒体库） | — | 0 | `bootstrap-electron.ts` |
| `image-cache:from-buffer` | invoke | A（附件与媒体库） | — | 0 | `bootstrap-electron.ts` |
| `image-cache:from-path` | invoke | A（附件与媒体库） | — | 0 | `bootstrap-electron.ts` |
| `image-cache:read-base64` | invoke | A（附件与媒体库） | — | 0 | `bootstrap-electron.ts` |
| `input-handoff:picture` | invoke | C-专项设计（安全边界）（安全边界待专项设计：用户填写的值只交给宿主执行（input-handoff）；方案出来前不动） | — | 0 | `maker-ipc/register.ts` |
| `input-handoff:raise` | invoke | C-专项设计（安全边界）（安全边界待专项设计：用户填写的值只交给宿主执行（input-handoff）；方案出来前不动） | — | 0 | `maker-ipc/register.ts` |
| `input-handoff:submit` | invoke | C-专项设计（安全边界）（安全边界待专项设计：用户填写的值只交给宿主执行（input-handoff）；方案出来前不动） | — | 0 | `maker-ipc/register.ts` |
| `layout:get` | event | 同步·本地（窗口读 profile：界面设置与首帧提示）（同步通道·界面设置：窗口本地读同一份 profile 文件） | 窗口本地照常处理 | 3 | `layout/index.ts` |
| `layout:reset` | invoke | contract | — | 0 | `layout/index.ts` |
| `layout:set` | invoke | contract | — | 0 | `layout/index.ts` |
| `learn:apply` | invoke | contract | — | 0 | `learn-host/registerIpc.ts` 等 2 个文件 |
| `learn:cancel` | invoke | contract | — | 0 | `learn-host/registerIpc.ts` 等 2 个文件 |
| `learn:discard` | invoke | contract | — | 0 | `learn-host/registerIpc.ts` 等 2 个文件 |
| `learn:get-proposal-diff` | invoke | contract | — | 0 | `learn-host/registerIpc.ts` 等 2 个文件 |
| `learn:list-runs` | invoke | contract | — | 18 | `learn-host/registerIpc.ts` 等 2 个文件 |
| `learn:start` | invoke | contract | — | 0 | `learn-host/registerIpc.ts` 等 2 个文件 |
| `legacy-migration:confirm` | invoke | W（窗口确认存量迁移对话框，只解开本进程等待中的迁移或清空阶段，与 get-state 同属桌面启动状态） | 窗口本地照常处理 | 0 | `legacyUserDataMigration.ts` |
| `legacy-migration:get-state` | invoke | W（窗口读取 Desktop 存量迁移执行进程的阶段和进度） | 窗口本地照常处理 | 1 | `legacyUserDataMigration.ts` |
| `live-screen-embed:channel-reply` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 两次快照都未注册（按需注册或未走到） | 0 | `remote-desktop-viewer/windows.ts` |
| `live-screen-embed:close` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 两次快照都未注册（按需注册或未走到） | 0 | `remote-desktop-viewer/windows.ts` |
| `live-screen-embed:ice` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 两次快照都未注册（按需注册或未走到） | 0 | `remote-desktop-viewer/windows.ts` |
| `live-screen-embed:open` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 两次快照都未注册（按需注册或未走到） | 0 | `remote-desktop-viewer/windows.ts` |
| `live-screen-embed:request` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 两次快照都未注册（按需注册或未走到） | 0 | `remote-desktop-viewer/windows.ts` |
| `live-screen-relay:frame` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 两次快照都未注册（按需注册或未走到） | 0 | `remote-desktop-viewer/windows.ts` |
| `live-screen-relay:host` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 两次快照都未注册（按需注册或未走到） | 0 | `remote-desktop-viewer/windows.ts` |
| `live-screen-relay:state` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 两次快照都未注册（按需注册或未走到） | 0 | `remote-desktop-viewer/windows.ts` |
| `local-agent:confirmation:answer` | invoke | A（设备互联与远程执行） | — | 0 | `local-agent/confirmation.ts` |
| `local-agent:connections` | invoke | A（设备互联与远程执行） | — | 1 | `bootstrap-electron.ts` |
| `local-agent:developer-connection` | invoke | A（设备互联与远程执行） | — | 1 | `bootstrap-electron.ts` |
| `local-agent:revoke` | invoke | A（设备互联与远程执行） | — | 0 | `bootstrap-electron.ts` |
| `local-agent:set-create-visible-sessions` | invoke | A（设备互联与远程执行） | — | 0 | `bootstrap-electron.ts` |
| `local-db:bots:choose-avatar` | invoke | C-两段式（窗口做界面动作，数据调 Host）（弹出系统选择框后写入后台数据：选择在窗口，结果归后台） | — | 0 | `localDb/ipc/bots.ts` |
| `local-db:bots:choose-avatar-source` | invoke | C-两段式（窗口做界面动作，数据调 Host）（弹出系统选择框后写入后台数据：选择在窗口，结果归后台） | — | 0 | `localDb/ipc/bots.ts` |
| `local-db:bots:create` | invoke | contract | — | 0 | `localDb/ipc/bots.ts` 等 2 个文件 |
| `local-db:bots:create-canonical-session` | invoke | contract | — | 0 | `localDb/ipc/bots.ts` 等 2 个文件 |
| `local-db:bots:dm-thread:ensure` | invoke | A（伙伴与 IM） | — | 0 | `localDb/ipc/bots.ts` |
| `local-db:bots:dm-thread:list` | invoke | A（伙伴与 IM） | — | 0 | `localDb/ipc/bots.ts` |
| `local-db:bots:generate-avatar` | invoke | A（伙伴与 IM） | — | 0 | `localDb/ipc/bots.ts` |
| `local-db:bots:generate-draft` | invoke | A（伙伴与 IM） | — | 0 | `localDb/ipc/bots.ts` |
| `local-db:bots:get` | invoke | contract | — | 0 | `localDb/ipc/bots.ts` 等 2 个文件 |
| `local-db:bots:history` | invoke | contract | — | 0 | `localDb/ipc/bots.ts` 等 2 个文件 |
| `local-db:bots:list` | invoke | contract | — | 5 | `localDb/ipc/bots.ts` 等 2 个文件 |
| `local-db:bots:memory:delete` | invoke | A（伙伴与 IM） | — | 0 | `localDb/ipc/bots.ts` |
| `local-db:bots:memory:list` | invoke | A（伙伴与 IM） | — | 0 | `localDb/ipc/bots.ts` |
| `local-db:bots:memory:read` | invoke | A（伙伴与 IM） | — | 0 | `localDb/ipc/bots.ts` |
| `local-db:bots:memory:update` | invoke | A（伙伴与 IM） | — | 0 | `localDb/ipc/bots.ts` |
| `local-db:bots:model-chain-settings-get` | invoke | contract | — | 6 | `localDb/ipc/bots.ts` 等 2 个文件 |
| `local-db:bots:model-chain-settings-reset` | invoke | contract | — | 0 | `localDb/ipc/bots.ts` 等 2 个文件 |
| `local-db:bots:model-chain-settings-set` | invoke | contract | — | 0 | `localDb/ipc/bots.ts` 等 2 个文件 |
| `local-db:bots:owns-project` | invoke | contract | — | 0 | `localDb/ipc/bots.ts` 等 2 个文件 |
| `local-db:bots:project-repository` | invoke | contract | — | 0 | `localDb/ipc/bots.ts` 等 2 个文件 |
| `local-db:bots:projects:list` | invoke | contract | — | 0 | `localDb/ipc/bots.ts` 等 2 个文件 |
| `local-db:bots:projects:set` | invoke | A（伙伴与 IM） | — | 0 | `localDb/ipc/bots.ts` |
| `local-db:bots:read-state:get` | invoke | contract | — | 1 | `maker-ipc/botReadStateIpc.ts` 等 2 个文件 |
| `local-db:bots:read-state:update` | invoke | contract | — | 6 | `maker-ipc/botReadStateIpc.ts` 等 2 个文件 |
| `local-db:bots:retry-invitation` | invoke | contract | — | 0 | `localDb/ipc/bots.ts` 等 2 个文件 |
| `local-db:bots:search-history` | invoke | contract | — | 0 | `localDb/ipc/bots.ts` 等 2 个文件 |
| `local-db:bots:skills:core` | invoke | contract | — | 0 | `localDb/ipc/botSkillSettingsIpc.ts` 等 2 个文件 |
| `local-db:bots:skills:delete` | invoke | contract | — | 0 | `localDb/ipc/botSkillSettingsIpc.ts` 等 2 个文件 |
| `local-db:bots:skills:list` | invoke | contract | — | 0 | `localDb/ipc/bots.ts` 等 2 个文件 |
| `local-db:bots:skills:read` | invoke | contract | — | 0 | `localDb/ipc/botSkillSettingsIpc.ts` 等 2 个文件 |
| `local-db:bots:skills:save` | invoke | contract | — | 0 | `localDb/ipc/botSkillSettingsIpc.ts` 等 2 个文件 |
| `local-db:bots:skills:set-enabled` | invoke | contract | — | 0 | `localDb/ipc/botSkillSettingsIpc.ts` 等 2 个文件 |
| `local-db:bots:update` | invoke | A（伙伴与 IM） | — | 0 | `localDb/ipc/bots.ts` |
| `local-db:bots:workbench:follow-scopes` | invoke | contract | — | 1 | `localDb/ipc/bots.ts` 等 2 个文件 |
| `local-db:bots:workspace-migration:cancel` | invoke | A（伙伴与 IM） | — | 0 | `bootstrap-electron.ts` |
| `local-db:bots:workspace-migration:choose-target` | invoke | C-两段式（窗口做界面动作，数据调 Host）（弹出系统选择框后写入后台数据：选择在窗口，结果归后台） | — | 0 | `bootstrap-electron.ts` |
| `local-db:bots:workspace-migration:restart` | invoke | A（伙伴与 IM） | — | 0 | `bootstrap-electron.ts` |
| `local-db:bots:workspace-migration:schedule` | invoke | A（伙伴与 IM） | — | 0 | `bootstrap-electron.ts` |
| `local-db:bots:workspace-migration:startup-progress` | invoke | A（伙伴与 IM） | — | 0 | `bootstrap-electron.ts` |
| `local-db:bots:workspace-migration:status` | invoke | A（伙伴与 IM） | — | 0 | `bootstrap-electron.ts` |
| `local-db:conversations:search` | invoke | contract | — | 0 | `localDb/ipc/search.desktop.ts` |
| `local-db:ensure-ready` | invoke | W（客户端仅在窗口进程记录用户并返回就绪，启动流程无需额外的 Host 握手） | 窗口本地照常处理 | 1 | `localDb/ipc/registerAll.ts` |
| `local-db:history:messages` | invoke | C-设备互联（两半已接通）（手机和远端窗口读历史走设备互联；Host 先核同账号历史访问，再用共享历史处理器读取。 见 packages/device-link/src/allowlist.ts:63、apps/host/src/device-link.ts:597。） | — | 0 | `localDb/ipc/history.desktop.ts` |
| `local-db:history:query` | invoke | A（任务、消息与输入队列） | — | 0 | `localDb/ipc/historyQuery.ts` |
| `local-db:maintenance:cancel-startup` | invoke | A（任务、消息与输入队列） | — | 0 | `bootstrap-electron.ts` |
| `local-db:maintenance:choose-backup-directory` | invoke | C-两段式（窗口做界面动作，数据调 Host）（弹出系统选择框后写入后台数据：选择在窗口，结果归后台） | — | 0 | `bootstrap-electron.ts` |
| `local-db:maintenance:last-result` | invoke | A（任务、消息与输入队列） | — | 2 | `bootstrap-electron.ts` |
| `local-db:maintenance:open-last-backup-directory` | invoke | C-两段式（窗口做界面动作，数据调 Host）（在访达／资源管理器或系统浏览器里打开后台持有的内容） | — | 0 | `bootstrap-electron.ts` |
| `local-db:maintenance:scan` | invoke | A（任务、消息与输入队列） | — | 0 | `bootstrap-electron.ts` |
| `local-db:maintenance:schedule` | invoke | A（任务、消息与输入队列） | — | 0 | `bootstrap-electron.ts` |
| `local-db:maintenance:startup-progress` | invoke | W（启动页读取 Desktop 打开本机库时自身瘦身作业的内存进度；Host 不跑这项作业） | 窗口本地照常处理 | 1 | `bootstrap-electron.ts` |
| `local-db:messages:around` | invoke | contract | — | 0 | `localDb/ipc/messages.ts` 等 2 个文件 |
| `local-db:messages:around-client-id` | invoke | contract | — | 0 | `localDb/ipc/messages.ts` |
| `local-db:messages:create` | invoke | contract | — | 0 | `localDb/ipc/messages.ts` |
| `local-db:messages:dismiss-error` | invoke | contract | — | 0 | `localDb/ipc/messages.ts` |
| `local-db:messages:estimatedSessionValue` | invoke | contract | — | 15 | `localDb/ipc/messages.ts` |
| `local-db:messages:list` | invoke | contract | — | 1 | `localDb/ipc/messages.ts` |
| `local-db:messages:updateAgentMeta` | invoke | contract | — | 0 | `localDb/ipc/messages.ts` 等 2 个文件 |
| `local-db:messages:updateContent` | invoke | A（任务、消息与输入队列） | — | 0 | `localDb/ipc/messages.ts` |
| `local-db:messages:view` | invoke | contract | — | 16 | `localDb/ipc/messages.ts` |
| `local-db:messages:view-intent` | invoke | C-设备互联（两半已接通）（本机历史视图不调此名称（makerChatStore 本机分支不发请求），只有远端会话视图经设备互联上报展开组；Host 写入当前调用的 historyView 状态。 见 apps/desktop/src/renderer/lib/makerChatStore.ts:11762、apps/mobile/src/device-link/historyViewCapability.ts:6、apps/host/src/device-link.ts:1979。） | — | 0 | `localDb/ipc/messages.ts` |
| `local-db:messages:work-details` | invoke | contract | — | 0 | `localDb/ipc/messages.ts` |
| `local-db:migration:startup-progress` | invoke | contract | — | 0 | `bootstrap-electron.ts` 等 2 个文件 |
| `local-db:orca-workflows:get-by-lead` | invoke | contract | — | 0 | `localDb/ipc/orcaTeams.ts` 等 2 个文件 |
| `local-db:orca-workflows:get-by-worker-session` | invoke | contract | — | 0 | `localDb/ipc/orcaTeams.ts` 等 2 个文件 |
| `local-db:orca-workflows:list-workers-by-lead` | invoke | contract | — | 0 | `localDb/ipc/orcaTeams.ts` 等 2 个文件 |
| `local-db:orca-workflows:list-workers-by-leads` | invoke | contract | — | 0 | `localDb/ipc/orcaTeams.ts` 等 2 个文件 |
| `local-db:orca-workflows:update-worker-status` | invoke | legacy（未见窗口调 updateWorkerStatus 桥。编排服务和 MCP 直接用 store 写成员状态；保留其写路径。 见 apps/desktop/src/main/maker-ipc/orcaTeamService.ts:1715、apps/host/src/agent/orca-mcp.ts:313。） | — | 0 | `localDb/ipc/orcaTeams.ts` |
| `local-db:project-aliases:delete` | invoke | contract | — | 0 | `localDb/ipc/projectAliases.ts` |
| `local-db:project-aliases:list` | invoke | contract | — | 15 | `localDb/ipc/projectAliases.ts` |
| `local-db:project-aliases:set` | invoke | contract | — | 0 | `localDb/ipc/projectAliases.ts` |
| `local-db:recent-workdirs:list` | invoke | contract | — | 3 | `localDb/ipc/recentWorkdirs.ts` |
| `local-db:recent-workdirs:remove` | invoke | contract | — | 0 | `localDb/ipc/recentWorkdirs.ts` 等 2 个文件 |
| `local-db:right-sidebar-tabs:close` | invoke | contract | — | 0 | `localDb/ipc/rightSidebarTabs.desktop.ts` |
| `local-db:right-sidebar-tabs:ensure-singleton` | invoke | contract | — | 0 | `localDb/ipc/rightSidebarTabs.desktop.ts` |
| `local-db:right-sidebar-tabs:list` | invoke | contract | — | 13 | `localDb/ipc/rightSidebarTabs.desktop.ts` |
| `local-db:right-sidebar-tabs:reorder` | invoke | contract | — | 0 | `localDb/ipc/rightSidebarTabs.desktop.ts` |
| `local-db:right-sidebar-tabs:setActive` | invoke | contract | — | 0 | `localDb/ipc/rightSidebarTabs.desktop.ts` |
| `local-db:right-sidebar-tabs:upsert` | invoke | contract | — | 0 | `localDb/ipc/rightSidebarTabs.desktop.ts` |
| `local-db:session-import:cancel` | invoke | A（任务、消息与输入队列） | — | 0 | `session-import/ipc.ts` |
| `local-db:session-import:relocate` | invoke | A（任务、消息与输入队列） | — | 0 | `session-import/ipc.ts` |
| `local-db:session-import:scan` | invoke | A（任务、消息与输入队列） | — | 1 | `session-import/ipc.ts` |
| `local-db:session-import:start` | invoke | A（任务、消息与输入队列） | — | 0 | `session-import/ipc.ts` |
| `local-db:session-import:status` | invoke | A（任务、消息与输入队列） | — | 1 | `session-import/ipc.ts` |
| `local-db:session-share:cancel` | invoke | A（任务、消息与输入队列） | — | 0 | `localDb/ipc/session-share.ts` |
| `local-db:session-share:classify-path` | invoke | C-窗口本地（用户在本窗口拖入或打开的本机文件：只做 stat 判断类型，或按敏感路径黑名单只读预览表格，与 read-file-bytes 同一读取方式） | 窗口本地照常处理 | 0 | `localDb/ipc/session-share.ts` |
| `local-db:session-share:commit` | invoke | A（任务、消息与输入队列） | — | 0 | `localDb/ipc/session-share.ts` |
| `local-db:session-share:export` | invoke | C-两段式（窗口做界面动作，数据调 Host）（任务、消息与输入队列，但处理函数用到窗口 API：BrowserWindow.getFocusedWindow、dialog；窗口做界面动作，数据那一半调 Host） | — | 0 | `localDb/ipc/session-share.ts` |
| `local-db:session-share:inspect` | invoke | C-两段式（窗口做界面动作，数据调 Host）（任务、消息与输入队列，但处理函数用到窗口 API：BrowserWindow.getFocusedWindow、dialog；窗口做界面动作，数据那一半调 Host） | — | 0 | `localDb/ipc/session-share.ts` |
| `local-db:session-share:unlock` | invoke | A（任务、消息与输入队列） | — | 0 | `localDb/ipc/session-share.ts` |
| `local-db:sessions:ack-interrupted` | invoke | contract | — | 0 | `localDb/ipc/sessions.ts` |
| `local-db:sessions:create` | invoke | contract | — | 1 | `localDb/ipc/sessions.ts` |
| `local-db:sessions:delete-status:v1` | invoke | C-设备互联（两半已接通）（轮询删除回执发给原设备，MCP 和窗口两端均有远端调用；接收器读对应删除回执。 见 apps/desktop/src/main/mcp-integrations/sessionStatusRemote.ts:181、apps/mobile/src/device-link/DeviceLinkContext.tsx:2703、apps/host/src/device-link.ts:1288、apps/host/src/main.ts:5181。） | — | 0 | `localDb/ipc/sessions.ts` |
| `local-db:sessions:discard-unused` | invoke | A（任务、消息与输入队列） | — | 0 | `localDb/ipc/sessions.ts` |
| `local-db:sessions:dismiss-pending-alerts` | invoke | contract | — | 0 | `localDb/ipc/sessions.ts` 等 2 个文件 |
| `local-db:sessions:error-tail-pending` | invoke | contract | — | 36 | `localDb/ipc/sessions.ts` |
| `local-db:sessions:get` | invoke | contract | — | 32 | `localDb/ipc/sessions.ts` |
| `local-db:sessions:get-many` | invoke | contract | — | 0 | `localDb/ipc/sessions.ts` 等 2 个文件 |
| `local-db:sessions:interrupted-awaiting-answer` | invoke | contract | — | 0 | `localDb/ipc/sessions.ts` 等 2 个文件 |
| `local-db:sessions:interrupted-pending` | invoke | contract | — | 1 | `localDb/ipc/sessions.ts` |
| `local-db:sessions:interrupted-resume-candidates` | invoke | contract | — | 1 | `localDb/ipc/sessions.ts` |
| `local-db:sessions:list` | invoke | contract | — | 12 | `localDb/ipc/sessions.ts` |
| `local-db:sessions:patch-meta` | invoke | A（任务、消息与输入队列） | — | 0 | `localDb/ipc/sessions.ts` |
| `local-db:sessions:project-archive` | invoke | A（任务、消息与输入队列） | — | 0 | `localDb/ipc/sessions.ts` |
| `local-db:sessions:resolve-references` | invoke | contract | — | 0 | `localDb/ipc/sessions.ts` 等 2 个文件 |
| `local-db:sessions:restore-if-archived` | invoke | A（任务、消息与输入队列） | — | 0 | `localDb/ipc/sessions.ts` |
| `local-db:sessions:set-pinned-card-summaries` | invoke | contract | — | 1 | `localDb/ipc/sessions.ts` 等 2 个文件 |
| `local-db:sessions:startup-auto-resume-summary` | invoke | contract | — | 0 | `localDb/ipc/sessions.ts` 等 2 个文件 |
| `local-db:sessions:touchUserSend` | invoke | contract | — | 0 | `localDb/ipc/sessions.ts` 等 2 个文件 |
| `local-db:sessions:update` | invoke | contract | — | 0 | `localDb/ipc/sessions.ts` |
| `local-db:subagent-runs:detail` | invoke | contract | — | 0 | `localDb/ipc/subagentRuns.ts` |
| `local-db:subagent-runs:list` | invoke | contract | — | 30 | `localDb/ipc/subagentRuns.ts` |
| `local-db:subagent-runs:transcript` | invoke | contract | — | 0 | `localDb/ipc/subagentRuns.ts` |
| `local-db:task-tags:execute` | invoke | contract | — | 0 | `localDb/ipc/taskTags.ts` |
| `local-network:request` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 两次快照都未注册（按需注册或未走到） | 0 | `local-network/index.ts` |
| `local-network:status` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 两次快照都未注册（按需注册或未走到） | 0 | `local-network/index.ts` |
| `local-themes:import` | invoke | C-两段式（窗口做界面动作，数据调 Host）（设置与偏好，但处理函数用到窗口 API：BrowserWindow.fromWebContents、dialog；窗口做界面动作，数据那一半调 Host） | — | 0 | `local-themes/register.ts` |
| `local-themes:list` | invoke | W（窗口刷新选中的本机主题，与桌面主题目录监视共用刷新器） | 窗口本地照常处理 | 1 | `local-themes/register.ts` |
| `local-themes:list-sync` | event | 同步·本地（窗口读 profile：界面设置与首帧提示）（同步通道·界面设置：窗口本地读同一份 profile 文件） | 窗口本地照常处理 | 3 | `local-themes/register.ts` |
| `local-themes:open-dir` | invoke | C-两段式（窗口做界面动作，数据调 Host）（在访达／资源管理器或系统浏览器里打开后台持有的内容） | — | 0 | `local-themes/register.ts` |
| `local-themes:write` | invoke | W（外观设置页把主题另存为 ~/.cindy/themes 下的新文件（原子写、不覆盖已有文件）；主题目录只由桌面加载，Host 不读） | 窗口本地照常处理 | 0 | `local-themes/register.ts` |
| `log-upload:accept-manual-consent` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 两次快照都未注册（按需注册或未走到） | 0 | `log-upload/index.ts` |
| `log-upload:diagnostics-preview` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 两次快照都未注册（按需注册或未走到） | 0 | `log-upload/structuredDiagnosticsRuntime.ts` |
| `log-upload:diagnostics-record` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 两次快照都未注册（按需注册或未走到） | 0 | `log-upload/structuredDiagnosticsRuntime.ts` |
| `log-upload:diagnostics-report-crash` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 两次快照都未注册（按需注册或未走到） | 0 | `log-upload/structuredDiagnosticsRuntime.ts` |
| `log-upload:diagnostics-send-crash-summary` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 两次快照都未注册（按需注册或未走到） | 0 | `log-upload/structuredDiagnosticsRuntime.ts` |
| `log-upload:diagnostics-snapshot` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 两次快照都未注册（按需注册或未走到） | 0 | `log-upload/structuredDiagnosticsRuntime.ts` |
| `log-upload:diagnostics-status` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 两次快照都未注册（按需注册或未走到） | 0 | `log-upload/structuredDiagnosticsRuntime.ts` |
| `log-upload:network-online` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 两次快照都未注册（按需注册或未走到） | 0 | `log-upload/structuredDiagnosticsRuntime.ts` |
| `log-upload:preview-manual` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 两次快照都未注册（按需注册或未走到） | 0 | `log-upload/index.ts` |
| `log-upload:reset-crash-auto` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `log-upload/index.ts` |
| `log-upload:set-crash-auto` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `log-upload/index.ts` |
| `log-upload:settings-get` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 2 | `log-upload/index.ts` |
| `log-upload:upload-now` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `log-upload/index.ts` |
| `login-item:get` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 2 | `login-item-ipc.ts` |
| `login-item:set` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `login-item-ipc.ts` |
| `maker:abort-session` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:agent-resource-settings:get` | invoke | contract | — | 2 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:agent-resource-settings:reset` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:agent-resource-settings:set` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:agent-task:stop` | invoke | contract | — | 0 | `maker-ipc/stopAgentTaskHandler.ts` 等 2 个文件 |
| `maker:agent:binary-version` | invoke | contract | — | 3 | `maker-ipc/binary-version.ts` 等 2 个文件 |
| `maker:agent:pi-kernel-install` | invoke | contract | — | 0 | `maker-ipc/pi-kernel.ts` 等 2 个文件 |
| `maker:agent:pi-kernel-state` | invoke | contract | — | 2 | `maker-ipc/pi-kernel.ts` 等 2 个文件 |
| `maker:agent:status` | invoke | contract | — | 13 | `maker-ipc/statusHandlers.ts` |
| `maker:android:get-config` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 1 | `maker-ipc/androidHandlers.ts` |
| `maker:android:prepare-adb` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/androidHandlers.ts` |
| `maker:android:set-adb-path` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/androidHandlers.ts` |
| `maker:android:set-default-device` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/androidHandlers.ts` |
| `maker:android:status` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/androidHandlers.ts` |
| `maker:answer-plugin-call:v1` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `mcp-apps/ipc.ts` |
| `maker:any-session-in-turn` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:api-key:present` | invoke | contract | — | 0 | `maker-ipc/authHandlers.ts` 等 2 个文件 |
| `maker:apply-new-maker-draft-pref` | invoke | C-设备互联（两半已接通）（远端草稿写回目标设备偏好，均经 deviceLink.invoke；Host 在持有期拒写并在写后核当前账号。 见 apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx:1498、apps/host/src/device-link.ts:1280。） | — | 0 | `maker-ipc/register.ts` |
| `maker:apply-new-maker-worktree-branch-pref` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/newMakerWorktreeBranchPreferenceHandler.ts` |
| `maker:apply-new-maker-worktree-pref` | invoke | C-设备互联（两半已接通）（远端草稿写回目标设备工作树偏好，均经 deviceLink.invoke；Host 在持有期拒写并在写后核当前账号。 见 apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx:5146、apps/host/src/device-link.ts:1287。） | — | 0 | `maker-ipc/newMakerWorktreePreferenceHandler.ts` |
| `maker:at-context:list` | invoke | W（当前可信窗口的浏览器标签与桌面窗口目录） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `maker-ipc/atContextListIpc.ts` |
| `maker:auth:cancel-login` | invoke | contract | — | 0 | `maker-ipc/authHandlers.ts` |
| `maker:auth:get-state` | invoke | contract | — | 1 | `maker-ipc/authHandlers.ts` |
| `maker:auth:logout` | invoke | contract | — | 0 | `maker-ipc/authHandlers.ts` |
| `maker:auth:trigger-login` | invoke | contract | — | 0 | `maker-ipc/authHandlers.ts` |
| `maker:auto-title` | invoke | contract | — | 1 | `maker-ipc/title.ts` 等 2 个文件 |
| `maker:auxiliary-model-health:dismiss` | invoke | contract | — | 0 | `maker-ipc/auxiliary-model-settings.ts` 等 2 个文件 |
| `maker:auxiliary-model-health:get` | invoke | contract | — | 0 | `utility-model/auxiliaryModelHealthService.ts` 等 2 个文件 |
| `maker:auxiliary-model-route-health:get` | invoke | contract | — | 0 | `maker-ipc/auxiliary-model-settings.ts` 等 2 个文件 |
| `maker:auxiliary-model-settings:get` | invoke | contract | — | 1 | `maker-ipc/auxiliary-model-settings.ts` 等 2 个文件 |
| `maker:auxiliary-model-settings:set` | invoke | contract | — | 0 | `maker-ipc/auxiliary-model-settings.ts` 等 2 个文件 |
| `maker:auxiliary-model-settings:test` | invoke | contract | — | 0 | `maker-ipc/auxiliary-model-settings.ts` 等 2 个文件 |
| `maker:background-task:output-tail` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:bot-delegation:cancel` | invoke | legacy（旧来宾任务已退役；处理器固定返回 UNSUPPORTED_CAPABILITY。白名单仍含通道，仅保留协议兼容。 见 apps/desktop/src/main/maker-ipc/retiredBotDelegationIpc.ts:7。） | — | 0 | `maker-ipc/retiredBotDelegationIpc.ts` |
| `maker:bot-delegations:list` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:bot-direct-message-thread:get` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:bot-group:continue` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:bot-group:create` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:bot-group:delete` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:bot-group:get` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:bot-group:list` | invoke | contract | — | 13 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:bot-group:outbox` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:bot-group:outbox-command` | invoke | contract | — | 51 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:bot-group:plan-continue` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:bot-group:plan-dismiss` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:bot-group:plan-edit` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:bot-group:plan-retry` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:bot-group:plan-start` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:bot-group:send` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:bot-group:set-members` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:bot-group:stop` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:bot-group:update` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:bot-lifecycle:action` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/botLifecycleService.ts` |
| `maker:bot-read-state` | invoke | A（伙伴与 IM） | — | 4 | `maker-ipc/register.ts` |
| `maker:browser:open-for-login` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:browser:status` | invoke | contract | — | 1 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:chat-embedding:get` | invoke | contract | — | 2 | `bootstrap-electron.ts` |
| `maker:chat-embedding:reset` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:chat-embedding:set` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:chat-file:cancel` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/index.ts` |
| `maker:chat-file:download` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/index.ts` |
| `maker:chat-file:fetch` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/index.ts` |
| `maker:chat-file:resolve-home` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/index.ts` |
| `maker:chat-file:stat` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/index.ts` |
| `maker:chat-folder:upload` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/index.ts` |
| `maker:chat-server:acceptInvite` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:createInvite` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:editMessage` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:chat-server:followThread` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:hiddenGroups` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:chat-server:listThreads` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:manage` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:mask` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:mentions` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:ownedBots` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:previewInvite` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:react` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:reactors` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:readers` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:refreshProfile` | invoke | legacy（chatServer.refreshProfile 的预载存在；生产群界面调 thread、reply 等方法。刷新处理函数调用 chat.refreshProfile，未找到外部 IPC 发起点。 见 apps/desktop/src/main/maker-ipc/chatServer.ts:3007。） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:reply` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:revokeInvite` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:shareToMain` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:status` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat-server:thread` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:chat:display-cache` | invoke | W（可信窗口按账号和端点读写对话展示缓存） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 2 | `maker-ipc/chatDisplayCacheIpc.ts` |
| `maker:claude-oauth:cancel` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `maker:claude-oauth:login` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `maker:claude-oauth:logout` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `maker:claude-oauth:status` | invoke | contract | — | 6 | `bootstrap-electron.ts` |
| `maker:claude-session-route:get` | invoke | contract | — | 7 | `bootstrap-electron.ts` |
| `maker:close-session` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:codex-compaction:get` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:codex-compaction:set` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:codex-runtime-route:get` | invoke | contract | — | 7 | `bootstrap-electron.ts` |
| `maker:collaboration-settings:get` | invoke | contract | — | 2 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:collaboration-settings:reset` | invoke | A（设置与偏好） | — | 0 | `maker-ipc/register.ts` |
| `maker:collaboration-settings:set` | invoke | A（设置与偏好） | — | 0 | `maker-ipc/register.ts` |
| `maker:compact-session` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:compaction:get-pct` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:compaction:get-state` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:compaction:reset-pct` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:compaction:set-pct` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:companion-avatar:resolve` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:companion-cloud:attachment` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:companion-cloud:caps` | invoke | C-设备互联（两半已接通）（设备协商交接版本与本机接收能力（apps/host/src/device-link.ts:447）） | — | 0 | `companion-cloud/control.ts` |
| `maker:companion-cloud:cindy-copies` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:companion-cloud:dismiss-notices` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:companion-cloud:flush` | invoke | C-设备互联（两半已接通）（当前主力按 botId 刷写源伙伴副本（apps/host/src/agent/companion-runtime.ts:937）） | — | 0 | `companion-cloud/control.ts` |
| `maker:companion-cloud:hand-over` | invoke | C-设备互联（两半已接通）（当前主力按伙伴、目标及忙时策略执行交接（apps/host/src/agent/companion-runtime.ts:933）） | — | 0 | `companion-cloud/control.ts` |
| `maker:companion-cloud:home-choices` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:companion-cloud:merge` | invoke | A（伙伴与 IM） | — | 0 | `companion-cloud/control.ts` |
| `maker:companion-cloud:merge-cindy` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:companion-cloud:repair-profile` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:companion-cloud:set-sync` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:companion-cloud:state` | invoke | contract | — | 1 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:companion-cloud:switch-home` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:companion-cloud:take-over` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:companion-cloud:targets` | invoke | C-设备互联（两半已接通）（当前主力按可选 botId 列出实际可接收的目标（apps/host/src/agent/companion-runtime.ts:932）） | — | 0 | `companion-cloud/control.ts` |
| `maker:companion-cloud:transcript` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:companion-live:read` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:companion-payload-plugins` | invoke | A（伙伴与 IM） | — | 0 | `maker-ipc/register.ts` |
| `maker:composer-draft:get` | invoke | C-设备互联（两半已接通）（设备端按 sessionKey 读取当前账号的草稿和修订（apps/host/src/device-link.ts:727）） | — | 0 | `maker-ipc/composerDraftSync.ts` |
| `maker:composer-draft:list` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/composerDraftSync.ts` |
| `maker:composer-draft:mutate` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/composerDraftSync.ts` |
| `maker:computer:cancel-permission-grant` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `maker-ipc/register.ts` |
| `maker:computer:check-update` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 1 | `maker-ipc/register.ts` |
| `maker:computer:driver-icon` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `maker-ipc/register.ts` |
| `maker:computer:grant-permissions` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `maker-ipc/register.ts` |
| `maker:computer:install-driver` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `maker-ipc/register.ts` |
| `maker:computer:permission-app-drag-end` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `maker-ipc/register.ts` |
| `maker:computer:permission-app-drag-start` | event | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `maker-ipc/register.ts` |
| `maker:computer:permission-guide-status` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `maker-ipc/register.ts` |
| `maker:computer:status` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 1 | `maker-ipc/register.ts` |
| `maker:computer:update-driver` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `maker-ipc/register.ts` |
| `maker:create-session` | invoke | contract | — | 0 | `maker-ipc/sessionCreateHandler.ts` 等 2 个文件 |
| `maker:cross-agent:convert` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cross-agent-convert/ipc.ts` |
| `maker:cross-agent:detect` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `cross-agent-convert/ipc.ts` |
| `maker:execute-desktop-command` | invoke | W（窗口斜杠命令目录与界面动作） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `commands/clientIpc.ts` 等 2 个文件 |
| `maker:export-session-html` | invoke | legacy（旧的窗口导出入口保留本地保存对话框） | — | 0 | `maker-ipc/register.ts` |
| `maker:file-browser:cache-put` | invoke | B（文件浏览的远端文件缓存与目录监视：缓存只由桌面写，监视绑定发起窗口，设备分支随 Desktop；客户端模式下照常注册，SSH 请求不受理） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `file-browser/index.ts` |
| `maker:file-browser:create-file` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/index.ts` |
| `maker:file-browser:create-folder` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/index.ts` |
| `maker:file-browser:delete-entry` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/index.ts` |
| `maker:file-browser:fetch-remote` | invoke | B（文件浏览的远端文件缓存与目录监视：缓存只由桌面写，监视绑定发起窗口，设备分支随 Desktop；客户端模式下照常注册，SSH 请求不受理） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `file-browser/index.ts` |
| `maker:file-browser:list-all` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/index.ts` |
| `maker:file-browser:list-dir` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/index.ts` |
| `maker:file-browser:read-cached` | invoke | B（文件浏览的远端文件缓存与目录监视：缓存只由桌面写，监视绑定发起窗口，设备分支随 Desktop；客户端模式下照常注册，SSH 请求不受理） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `file-browser/index.ts` |
| `maker:file-browser:read-file` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/index.ts` |
| `maker:file-browser:rename-entry` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/index.ts` |
| `maker:file-browser:start-watch` | invoke | B（文件浏览的远端文件缓存与目录监视：缓存只由桌面写，监视绑定发起窗口，设备分支随 Desktop；客户端模式下照常注册，SSH 请求不受理） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `file-browser/index.ts` |
| `maker:file-browser:stat` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/index.ts` |
| `maker:file-browser:stop-watch` | invoke | B（文件浏览的远端文件缓存与目录监视：缓存只由桌面写，监视绑定发起窗口，设备分支随 Desktop；客户端模式下照常注册，SSH 请求不受理） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `file-browser/index.ts` |
| `maker:file-browser:write-file` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/index.ts` |
| `maker:fork` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/fork.ts` |
| `maker:fork-strip-encrypted` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/fork.ts` |
| `maker:generate-title` | invoke | contract | — | 0 | `maker-ipc/title.ts` 等 2 个文件 |
| `maker:get-capabilities` | invoke | contract | — | 15 | `maker-ipc/register.ts` |
| `maker:get-context-breakdown` | invoke | contract | — | 0 | `maker-ipc/contextBreakdown.ts` 等 2 个文件 |
| `maker:get-context-usage` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:get-context-window-bounds` | invoke | contract | — | 16 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:get-new-maker-defaults` | invoke | C-设备互联（两半已接通）（远端新任务草稿读目标设备默认值，均经 deviceLink.invoke；Host 校验 agentKind 后读 Host 默认值。 见 apps/desktop/src/renderer/features/cc-agent/useRemoteDraftDefaults.ts:109、apps/host/src/device-link.ts:724。） | — | 0 | `maker-ipc/register.ts` |
| `maker:get-new-maker-worktree-branch-pref` | invoke | contract | — | 0 | `maker-ipc/newMakerWorktreeBranchPreferenceHandler.ts` 等 2 个文件 |
| `maker:get-pending-interactions` | invoke | contract | — | 30 | `maker-ipc/register.ts` |
| `maker:get-plugin-engine-usage` | invoke | contract | — | 0 | `maker-ipc/pluginEnginesIpc.ts` |
| `maker:get-plugin-write-access-recovery` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:get-session-agent-switch-intent` | invoke | contract | — | 16 | `maker-ipc/sessionAgentSwitchHandler.ts` |
| `maker:get-session-tree` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:get-workflow-progress` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:git-safety:get` | invoke | contract | — | 3 | `bootstrap-electron.ts` |
| `maker:git-safety:reset` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:git-safety:set` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:goal:clear` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/goal.ts` |
| `maker:goal:get-status` | invoke | contract | — | 15 | `maker-ipc/goal.ts` 等 2 个文件 |
| `maker:goal:pause` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/goal.ts` |
| `maker:goal:resume` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/goal.ts` |
| `maker:goal:set` | invoke | contract | — | 0 | `maker-ipc/goal.ts` 等 2 个文件 |
| `maker:goal:update` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/goal.ts` |
| `maker:group-bot-settings:get` | invoke | A（设置与偏好） | — | 0 | `maker-ipc/register.ts` |
| `maker:group-bot-settings:list` | invoke | A（设置与偏好） | — | 0 | `maker-ipc/register.ts` |
| `maker:group-bot-settings:resume-guests` | invoke | A（设置与偏好） | — | 0 | `maker-ipc/register.ts` |
| `maker:group-bot-settings:set` | invoke | A（设置与偏好） | — | 0 | `maker-ipc/register.ts` |
| `maker:help:ask` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/help.ts` |
| `maker:help:feedback:create` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/help-feedback.ts` |
| `maker:hook-control:add-binding` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:add-project` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:bind-revoke` | invoke | legacy（云设置同名方法发送 set-enabled。管理服务撤销时直接调用 manager.bindRevoke，二者都不使用此 IPC。保留底层撤销。 见 apps/desktop/src/renderer/features/cloud-settings/cloudImTarget.ts:141、apps/desktop/src/main/host-settings/managementBots.ts:159。） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:bind-start` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:cancel-pending-bind` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:get` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:provider-bind-cancel` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:provider-bind-revoke` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:provider-bind-select` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:provider-bind-start` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:provider-open-action` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:rebind-team` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:revoke-team` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:set-enabled` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:set-lifecycle-announcement` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:set-provider-companion` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:set-provider-default-workspace` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:set-provider-enabled` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:set-slack-communications` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:set-x-companion` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:shared-prefs-get` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:shared-prefs-set` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:telegram-behavior-get` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:telegram-behavior-set` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:telegram-group-activation-set` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:telegram-groups-list` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:workspace-provider-source-get` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:hook-control:workspace-provider-source-set` | invoke | A（记忆、学习与钩子） | — | 0 | `hook-control/ipc.ts` |
| `maker:html-preview:cancel` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/html-preview-ipc.ts` |
| `maker:html-preview:open` | invoke | C-后台（任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时） | — | 0 | `file-browser/html-preview-ipc.ts` |
| `maker:im-chat-settings:list` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/chatSettingsIpc.ts` |
| `maker:im-chat-settings:resume-members` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/chatSettingsIpc.ts` |
| `maker:im-chat-settings:set` | invoke | A（伙伴与 IM） | — | 0 | `im/shared/chatSettingsIpc.ts` |
| `maker:im-default-settings:get` | invoke | contract | — | 6 | `bootstrap-electron.ts` |
| `maker:im-default-settings:reset` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:im-default-settings:set` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:images:retry` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:input:cancel-usage-limit-wait` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:input:clear-error` | invoke | contract | — | 0 | `maker-ipc/register.ts` |
| `maker:input:clear-session` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:input:compact` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:input:enqueue` | invoke | contract | — | 1 | `maker-ipc/register.ts` |
| `maker:input:get-projection` | invoke | contract | — | 15 | `maker-ipc/register.ts` |
| `maker:input:move` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:input:remove` | invoke | contract | — | 0 | `maker-ipc/register.ts` |
| `maker:input:resume` | invoke | contract | — | 0 | `maker-ipc/register.ts` |
| `maker:input:retry-last-error` | invoke | contract | — | 0 | `maker-ipc/register.ts` |
| `maker:input:session-reference-capability` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:input:set-edit-lock` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:input:set-expanded` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:input:set-hold` | invoke | contract | — | 0 | `maker-ipc/register.ts` |
| `maker:input:set-interaction-lock` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:input:steer` | invoke | contract | — | 0 | `maker-ipc/register.ts` |
| `maker:input:stop` | invoke | contract | — | 0 | `maker-ipc/register.ts` |
| `maker:input:update-content` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:input:update-text` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:issues:list-mine` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 1 | `maker-ipc/my-issues.ts` |
| `maker:issues:snapshot-mine` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 1 | `maker-ipc/my-issues.ts` |
| `maker:list-active` | invoke | contract | — | 1 | `maker-ipc/register.ts` |
| `maker:list-agent-commands` | invoke | contract | — | 47 | `maker-ipc/register.ts` |
| `maker:list-agent-skills` | invoke | contract | — | 32 | `maker-ipc/register.ts` |
| `maker:list-available-agents` | invoke | contract | — | 11 | `maker-ipc/register.ts` |
| `maker:list-customizations` | invoke | legacy（旧的桌面自定义项查询保留兼容） | — | 0 | `maker-ipc/register.ts` |
| `maker:list-desktop-commands` | invoke | W（窗口斜杠命令目录与界面动作） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 47 | `commands/clientIpc.ts` 等 2 个文件 |
| `maker:list-plugin-engines` | invoke | contract | — | 0 | `maker-ipc/pluginEnginesIpc.ts` |
| `maker:llamacpp:cancel` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/llamaCppIpc.ts` |
| `maker:llamacpp:download` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/llamaCppIpc.ts` |
| `maker:llamacpp:ensure` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/llamaCppIpc.ts` |
| `maker:llamacpp:files` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/llamaCppIpc.ts` |
| `maker:llamacpp:install` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/llamaCppIpc.ts` |
| `maker:llamacpp:start` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/llamaCppIpc.ts` |
| `maker:llamacpp:status` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/llamaCppIpc.ts` |
| `maker:llamacpp:stop` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/llamaCppIpc.ts` |
| `maker:local-model:abort` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/ipc.ts` |
| `maker:local-model:delete` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/ipc.ts` |
| `maker:local-model:discard-paused` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/ipc.ts` |
| `maker:local-model:ensure` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/ipc.ts` |
| `maker:local-model:install` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/ipc.ts` |
| `maker:local-model:install-abort` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/ipc.ts` |
| `maker:local-model:list` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/ipc.ts` |
| `maker:local-model:pull` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/ipc.ts` |
| `maker:local-model:set-in-picker` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/ipc.ts` |
| `maker:local-model:start` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/ipc.ts` |
| `maker:local-model:status` | invoke | A（供应商与模型） | — | 0 | `local-model-runtime/ipc.ts` |
| `maker:lsp-mode:get` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 1 | `bootstrap-electron.ts` |
| `maker:lsp-mode:set` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `bootstrap-electron.ts` |
| `maker:machine:status` | invoke | C-设备互联（两半已接通）（远端调用由 Host 的 device-link 注册并执行） | — | 0 | `maker-ipc/register.ts` |
| `maker:maker-memory:reset` | invoke | A（记忆、学习与钩子） | — | 0 | `maker-ipc/register.ts` |
| `maker:maker-memory:set-enabled` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:mark-orca-role` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:mcp-apps:v1` | invoke | C-两段式（窗口做界面动作，数据调 Host）（插件、技能与 MCP，但处理函数用到窗口 API：BrowserWindow.fromWebContents、BrowserWindow.getFocusedWindow、shell；窗口做界面动作，数据那一半调 Host） | — | 0 | `mcp-apps/ipc.ts` |
| `maker:mcp:custom:create` | invoke | contract | — | 0 | `maker-ipc/mcpHandlers.ts` 等 2 个文件 |
| `maker:mcp:custom:delete` | invoke | contract | — | 0 | `maker-ipc/mcpHandlers.ts` 等 2 个文件 |
| `maker:mcp:custom:list` | invoke | contract | — | 1 | `maker-ipc/mcpHandlers.ts` 等 2 个文件 |
| `maker:mcp:custom:refresh` | invoke | contract | — | 0 | `maker-ipc/mcpHandlers.ts` 等 2 个文件 |
| `maker:mcp:custom:update` | invoke | contract | — | 0 | `maker-ipc/mcpHandlers.ts` 等 2 个文件 |
| `maker:mcp:duplicates:choose` | invoke | contract | — | 0 | `maker-ipc/mcpHandlers.ts` 等 2 个文件 |
| `maker:mcp:duplicates:list` | invoke | contract | — | 1 | `maker-ipc/mcpHandlers.ts` 等 2 个文件 |
| `maker:memory-entries:delete` | invoke | contract | — | 0 | `maker-ipc/makerMemoryEntriesService.ts` 等 2 个文件 |
| `maker:memory-entries:list` | invoke | contract | — | 0 | `maker-ipc/makerMemoryEntriesService.ts` 等 2 个文件 |
| `maker:memory-entries:read` | invoke | contract | — | 0 | `maker-ipc/makerMemoryEntriesService.ts` 等 2 个文件 |
| `maker:memory-entries:scopes` | invoke | contract | — | 0 | `maker-ipc/makerMemoryEntriesService.ts` 等 2 个文件 |
| `maker:memory-entries:update` | invoke | contract | — | 0 | `maker-ipc/makerMemoryEntriesService.ts` 等 2 个文件 |
| `maker:memory:get` | invoke | contract | — | 3 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:memory:get-settings` | invoke | contract | — | 2 | `maker-host/memory-settings-bootstrap.ts` 等 2 个文件 |
| `maker:memory:get-settings-state` | invoke | contract | — | 1 | `maker-host/memory-settings-bootstrap.ts` 等 2 个文件 |
| `maker:memory:preserve-legacy-maker-disabled` | invoke | contract | — | 0 | `maker-host/memory-settings-bootstrap.ts` 等 2 个文件 |
| `maker:memory:reset` | invoke | A（记忆、学习与钩子） | — | 0 | `maker-ipc/register.ts` |
| `maker:memory:reset-settings` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:memory:set` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:memory:tidy-run` | invoke | A（记忆、学习与钩子） | — | 0 | `maker-ipc/register.ts` |
| `maker:memory:tidy-set-cadence` | invoke | A（记忆、学习与钩子） | — | 0 | `maker-ipc/register.ts` |
| `maker:memory:tidy-status` | invoke | A（记忆、学习与钩子） | — | 0 | `maker-ipc/register.ts` |
| `maker:message:delete` | invoke | contract | — | 0 | `maker-ipc/messageDeleteHandler.ts` 等 2 个文件 |
| `maker:model-catalog:read` | invoke | C-设备互联（两半已接通）（远端调用由 Host 的 device-link 注册并执行） | — | 0 | `maker-ipc/register.ts` |
| `maker:model-compaction:set` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:model-context-limit:get` | invoke | contract | — | 20 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:model-context-limit:reset` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:model-context-limit:set` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:model-disable:set` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:model-favorites:apply` | invoke | contract | — | 0 | `maker-ipc/modelFavoritesSync.ts` 等 2 个文件 |
| `maker:model-favorites:get` | invoke | contract | — | 0 | `maker-ipc/modelFavoritesSync.ts` 等 2 个文件 |
| `maker:model-image-input:get` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:model-image-input:set` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:model-price-override:get` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:model-price-override:reset` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:model-price-override:set` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:model-visibility:legacy-owner-claim-sync` | event | contract | — | 0 | `bootstrap-electron.ts` 等 2 个文件 |
| `maker:model-visibility:sync` | invoke | contract | — | 7 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:navigate-session-tree` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:open-session-in-new-window` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `maker:open-session-in-new-window-if-dropped-outside` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `maker:orca:execution-devices` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:orca:remote-worker:archive` | invoke | C-设备互联（两半已接通）（控制设备经设备互联向成员设备归档 Worker；Host receiver 由 createHostRemoteWorker 装配，本机窗口不按此名称调用。 见 apps/desktop/src/main/maker-ipc/orcaRemoteWorkerHost.ts:293、apps/host/src/agent/orca-remote-worker.ts:40、apps/host/src/device-link.ts:1191、apps/host/src/main.ts:5633。） | — | 0 | `maker-ipc/orcaRemoteWorkerHost.ts` |
| `maker:orca:remote-worker:bridge` | invoke | C-设备互联（两半已接通）（编排桥向控制设备发请求；Host 在同账号上下文将请求交给当前 orca 实例。 见 apps/host/src/device-link.ts:1082、apps/host/src/main.ts:1430、apps/host/src/agent/orca.ts:951。） | — | 0 | `maker-ipc/register.ts` |
| `maker:orca:remote-worker:caps` | invoke | C-设备互联（两半已接通）（设备能力探测由目标设备处理，正式 Host 提供 receiver.caps。 见 apps/host/src/device-link.ts:1141、apps/host/src/device-link.ts:1148、apps/host/src/main.ts:5262。） | — | 0 | `maker-ipc/orcaRemoteWorkerHost.ts` |
| `maker:orca:remote-worker:models` | invoke | C-设备互联（两半已接通）（成员设备接收同账号控制端的目录请求，查询本机模型；不支持的目标由执行端明确拒绝。 见 apps/desktop/src/main/maker-ipc/orcaRemoteWorkers.ts、apps/host/src/device-link.ts、apps/host/src/agent/session-handoff.ts。） | — | 0 | `maker-ipc/orcaRemoteWorkerHost.ts` |
| `maker:orca:remote-worker:open` | invoke | C-设备互联（两半已接通）（控制设备经设备互联向成员设备开 Worker；Host receiver 由 createHostRemoteWorker 装配，本机窗口不按此名称调用。 见 apps/desktop/src/main/maker-ipc/orcaRemoteWorkerHost.ts:293、apps/host/src/agent/orca-remote-worker.ts:40、apps/host/src/device-link.ts:1191、apps/host/src/main.ts:5633。） | — | 0 | `maker-ipc/orcaRemoteWorkerHost.ts` |
| `maker:orca:remote-worker:release` | invoke | C-设备互联（两半已接通）（结束运行时向成员设备释放；Host receiver 处理 release。 见 apps/host/src/device-link.ts:1145、apps/host/src/device-link.ts:1148、apps/host/src/main.ts:5262。） | — | 0 | `maker-ipc/orcaRemoteWorkerHost.ts` |
| `maker:persist-turn-error-deferred` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:pi-compaction:get-pct` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:pi-compaction:get-state` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:pi-compaction:reset-pct` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:pi-compaction:set-pct` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:pi-packages:list` | invoke | contract | — | 1 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:pi-packages:mutate` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:pi-subagent:control` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:plugin-setup:submit-inline` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:plugins:clear-enabled` | invoke | contract | — | 0 | `maker-ipc/pluginEnableHandlers.ts` 等 2 个文件 |
| `maker:plugins:clear-project-enabled` | invoke | contract | — | 0 | `maker-ipc/projectPluginPolicyHandlers.ts` 等 2 个文件 |
| `maker:plugins:get-state` | invoke | contract | — | 21 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:plugins:list` | invoke | contract | — | 1 | `maker-ipc/pluginListHandler.ts` 等 2 个文件 |
| `maker:plugins:set-enabled` | invoke | contract | — | 0 | `maker-ipc/pluginEnableHandlers.ts` 等 2 个文件 |
| `maker:plugins:set-project-enabled` | invoke | contract | — | 0 | `maker-ipc/projectPluginPolicyHandlers.ts` 等 2 个文件 |
| `maker:predict-prompt` | invoke | contract | — | 0 | `maker-ipc/title.ts` 等 2 个文件 |
| `maker:project-automation:list-consents` | invoke | contract | — | 0 | `maker-ipc/project-automation.ts` 等 2 个文件 |
| `maker:project-automation:pending-imports` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 1 | `maker-ipc/project-automation.ts` |
| `maker:project-automation:reconcile` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/project-automation.ts` |
| `maker:project-automation:remove-schedule` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/project-automation.ts` |
| `maker:project-automation:revoke-consent` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/project-automation.ts` |
| `maker:project-automation:upsert-schedule` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/project-automation.ts` |
| `maker:provider-share:received-catalogs` | invoke | A（供应商与模型） | — | 0 | `device-link/providerShareRuntime.ts` |
| `maker:provider:account-usage` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:bailian-quota-connection` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:custom:create` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:provider:custom:delete` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:provider:custom:disconnect` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:provider:custom:update` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:provider:detect` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:import:cancel` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:import:confirm` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:import:file` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:import:local-edit` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:import:local-scan` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:import:preview` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:list` | invoke | contract | — | 24 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:local-cli-scan` | invoke | contract | — | 1 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:provider:models-auto-refresh` | invoke | A（供应商与模型） | — | 1 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:models-fetch` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:models-rediscover` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:models-refresh` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:oauth:cancel` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:oauth:login` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:oauth:logout` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:order:set` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:provider:presentation:set` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:provider:presets` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:provider:qianfan-quota-connection` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:provider:remote-access:set` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:provider:run-location:set` | invoke | contract | — | 0 | `maker-ipc/providerHandlers.ts` 等 2 个文件 |
| `maker:provider:test-connection` | invoke | A（供应商与模型） | — | 0 | `maker-ipc/providerHandlers.ts` |
| `maker:redeem-composer-attachment-drag` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `mcp-apps/ipc.ts` |
| `maker:refresh-plugin-engines` | invoke | contract | — | 0 | `maker-ipc/pluginEnginesIpc.ts` |
| `maker:regenerate-title` | invoke | contract | — | 0 | `maker-ipc/title.ts` 等 2 个文件 |
| `maker:remote-resources:get` | invoke | C-设备互联（两半已接通）（远端资源只由另一台设备经 deviceLink.invoke 调用；Host 用同账号设备上下文和资源访问校验后交给 RemoteResourceRegistry。 见 apps/desktop/src/renderer/features/plugin/remotePluginManagementClient.ts:55、apps/desktop/src/preload/remoteReadBridge.ts:9、apps/host/src/device-link.ts:482。） | — | 0 | `device-link/remoteResourcesCore.ts` |
| `maker:remote-resources:invoke` | invoke | C-设备互联（两半已接通）（远端资源只由另一台设备经 deviceLink.invoke 调用；Host 用同账号设备上下文和资源访问校验后交给 RemoteResourceRegistry。 见 apps/desktop/src/renderer/features/plugin/remotePluginManagementClient.ts:55、apps/desktop/src/preload/remoteReadBridge.ts:9、apps/host/src/device-link.ts:482。） | — | 0 | `device-link/remoteResourcesCore.ts` |
| `maker:remote-resources:list` | invoke | C-设备互联（两半已接通）（远端资源只由另一台设备经 deviceLink.invoke 调用；Host 用同账号设备上下文和资源访问校验后交给 RemoteResourceRegistry。 见 apps/desktop/src/renderer/features/plugin/remotePluginManagementClient.ts:55、apps/desktop/src/preload/remoteReadBridge.ts:9、apps/host/src/device-link.ts:482。） | — | 0 | `device-link/remoteResourcesCore.ts` |
| `maker:remote-resources:manifest` | invoke | C-设备互联（两半已接通）（远端资源只由另一台设备经 deviceLink.invoke 调用；Host 用同账号设备上下文和资源访问校验后交给 RemoteResourceRegistry。 见 apps/desktop/src/renderer/features/plugin/remotePluginManagementClient.ts:55、apps/desktop/src/preload/remoteReadBridge.ts:9、apps/host/src/device-link.ts:482。） | — | 0 | `device-link/remoteResourcesCore.ts` |
| `maker:remote-ssh:add` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:add-key-to-agent` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:build-install-cmd` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:build-install-cmd-inline` | invoke | W（添加 SSH 主机时按窗口填写的用户、主机名与公钥路径拼出安装命令，不读写本机或 Host 状态；客户端模式也由本机窗口注册） | 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测） | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:cc-mgr-dismiss-pending-upgrade` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:cc-mgr-force-upgrade` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:cc-mgr-list-pending-upgrades` | invoke | A（设备互联与远程执行） | — | 1 | `remote-ssh/index.ts` |
| `maker:remote-ssh:check-codex-auth` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:connect` | invoke | contract | — | 0 | `remote-ssh/index.ts` 等 2 个文件 |
| `maker:remote-ssh:disconnect` | invoke | contract | — | 0 | `remote-ssh/index.ts` 等 2 个文件 |
| `maker:remote-ssh:generate-key` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:has-any-auto-connect-host` | invoke | legacy（预载的布尔查询无消费者。读取目录的 list 有真实设置页调用，不能把整个 SSH 家族一起改归属。 见 apps/desktop/src/main/remote-ssh/ssh-host-prefs-store.ts:77、apps/desktop/src/renderer/components/new-chat/AddRemoteProjectDialog.tsx:162。） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:install-agent` | invoke | contract | — | 0 | `remote-ssh/index.ts` 等 2 个文件 |
| `maker:remote-ssh:list` | invoke | A（设备互联与远程执行） | — | 7 | `remote-ssh/index.ts` |
| `maker:remote-ssh:list-codex-models` | invoke | contract | — | 0 | `remote-ssh/index.ts` 等 2 个文件 |
| `maker:remote-ssh:list-local-keys` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:list-remote-dir` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:mkdir-p-remote` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:prepare-codex-daemon` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:remote-ssh:probe-agent` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:read-pubkey` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:reload-config` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:remove` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:review-host-key` | invoke | C-两段式（窗口做界面动作，数据调 Host）（设备互联与远程执行，但处理函数用到窗口 API：BrowserWindow.fromWebContents；窗口做界面动作，数据那一半调 Host） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:run-agent-one-shot` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:set-auto-connect` | invoke | contract | — | 0 | `remote-ssh/index.ts` 等 2 个文件 |
| `maker:remote-ssh:stat-remote-path` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:sync-codex-auth` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:uninstall-agent` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:update` | invoke | A（设备互联与远程执行） | — | 0 | `remote-ssh/index.ts` |
| `maker:remote-ssh:update-preferences` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:resolve-interaction` | invoke | contract | — | 0 | `maker-ipc/register.ts` |
| `maker:resolve-session-workspace-kind` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:retry-plugin-write-access` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:review:start` | invoke | contract | — | 0 | `maker-ipc/reviewStartHandler.ts` 等 2 个文件 |
| `maker:rewind:commit` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/rewind.ts` |
| `maker:rewind:preview` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/rewind.ts` |
| `maker:rsb-window:close` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `right-sidebar-window/ipc.ts` |
| `maker:rsb-window:get-context` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `right-sidebar-window/ipc.ts` |
| `maker:rsb-window:get-state` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 46 | `right-sidebar-window/ipc.ts` |
| `maker:rsb-window:open` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `right-sidebar-window/ipc.ts` |
| `maker:rsb-window:ready` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `right-sidebar-window/ipc.ts` |
| `maker:rsb-window:send-command` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `right-sidebar-window/ipc.ts` |
| `maker:rsb-window:set-context` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 18 | `right-sidebar-window/ipc.ts` |
| `maker:rsb-window:set-detached` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `right-sidebar-window/ipc.ts` |
| `maker:run` | invoke | legacy（预留的 MetaAgent 入口固定返回错误） | — | 0 | `maker-ipc/register.ts` |
| `maker:runtime-plugins` | invoke | contract | — | 0 | `maker-ipc/register.ts` |
| `maker:scan-at-resources` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:schedule:create` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:create-from-template` | invoke | A（自动化） | — | 0 | `maker-ipc/schedule.ts` |
| `maker:schedule:create:v2` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:schedule:delete` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:delete-run` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:feishu-delivery` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:generate-pre-run-hook` | invoke | A（自动化） | — | 0 | `maker-ipc/schedule.ts` |
| `maker:schedule:get` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:get-inflight-count` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:get-runtime-state` | invoke | contract | — | 1 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:get-unread-count` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:get:v2` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:schedule:group-delivery` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:group-delivery-targets` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:list` | invoke | contract | — | 1 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:list-cost-summaries` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:list-runs` | invoke | contract | — | 1 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:list-runs:v2` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:schedule:list-sidebar-index-runs` | invoke | contract | — | 2 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:list-templates` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:list:v2` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:schedule:mark-all-runs-read` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:mark-run-read` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:mark-schedule-runs-read` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:pause` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:resume` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:run-now` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:script-capability-status` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:test-pre-run-hook` | invoke | A（自动化） | — | 0 | `maker-ipc/schedule.ts` |
| `maker:schedule:update` | invoke | contract | — | 0 | `maker-ipc/schedule.ts` 等 2 个文件 |
| `maker:schedule:update:v2` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:schedule:webhook-account` | invoke | A（自动化） | — | 0 | `maker-ipc/schedule.ts` |
| `maker:schedule:webhook-receiver` | invoke | A（自动化） | — | 1 | `maker-ipc/schedule.ts` |
| `maker:schedule:webhook-release` | invoke | A（自动化） | — | 0 | `maker-ipc/schedule.ts` |
| `maker:schedule:webhook-restore` | invoke | A（自动化） | — | 0 | `maker-ipc/schedule.ts` |
| `maker:schedule:webhook-rotate-url` | invoke | A（自动化） | — | 0 | `maker-ipc/schedule.ts` |
| `maker:schedule:webhook-set-secret` | invoke | A（自动化） | — | 0 | `maker-ipc/schedule.ts` |
| `maker:schedule:webhook-status` | invoke | A（自动化） | — | 0 | `maker-ipc/schedule.ts` |
| `maker:search:cancel` | invoke | contract | — | 0 | `file-browser/search/hostProjectSearch.ts` 等 2 个文件 |
| `maker:search:start` | invoke | contract | — | 0 | `file-browser/search/hostProjectSearch.ts` 等 2 个文件 |
| `maker:secondary-window:claim-right-sidebar` | invoke | B（窗口外壳、窗口布局与多窗口） | 两次快照都未注册（按需注册或未走到） | 0 | `secondary-windows.ts` |
| `maker:secondary-window:handoff-right-sidebar` | invoke | B（窗口外壳、窗口布局与多窗口） | 两次快照都未注册（按需注册或未走到） | 0 | `secondary-windows.ts` |
| `maker:secondary-window:presentation-ready` | event | B（窗口外壳、窗口布局与多窗口） | 两次快照都未注册（按需注册或未走到） | 0 | `secondary-windows.ts` |
| `maker:secondary-window:renderer-ready` | event | B（窗口外壳、窗口布局与多窗口） | 两次快照都未注册（按需注册或未走到） | 0 | `secondary-windows.ts` |
| `maker:send` | invoke | contract | — | 0 | `maker-ipc/sessionSendHandler.ts` 等 2 个文件 |
| `maker:session-background-activity` | invoke | contract | — | 15 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:session-background-activity:list` | invoke | contract | — | 1 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:session-background-tasks:list` | invoke | contract | — | 28 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:session-background-tasks:stop` | invoke | contract | — | 0 | `maker-ipc/stopSessionBackgroundTasksHandler.ts` 等 2 个文件 |
| `maker:session-background-work:list` | invoke | contract | — | 1 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:session-drag-preview:end` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `maker:session-drag-preview:start` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `maker:session-in-turn` | invoke | C-设备互联（两半已接通）（远端调用由 Host 的 device-link 注册并执行） | — | 0 | `maker-ipc/register.ts` |
| `maker:session-runtime-fallback:get` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:session-runtime-fallback:reset` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:session-runtime-fallback:set` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:session:commit-provisional` | invoke | contract | — | 1 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:session:disable-orca` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/orcaTeamUiHandlers.ts` |
| `maker:session:discard-provisional` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:session:enable-orca` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/orcaTeamUiHandlers.ts` |
| `maker:session:handoff` | invoke | C-设备互联（两半已接通）（远端调用由 Host 的 device-link 注册并执行） | — | 0 | `maker-ipc/sessionHandoffCore.ts` |
| `maker:session:prewarm` | invoke | contract | — | 1 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:session:turn-active` | invoke | contract | — | 2 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:set-context-window-budget` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:set-effort` | invoke | contract | — | 0 | `maker-ipc/register.ts` |
| `maker:set-extra-dirs` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:set-fast-mode` | invoke | contract | — | 0 | `maker-ipc/register.ts` |
| `maker:set-model` | invoke | contract | — | 0 | `maker-ipc/sessionSetModelHandler.ts` |
| `maker:set-permission-mode` | invoke | contract | — | 0 | `maker-ipc/register.ts` |
| `maker:set-plan-mode` | invoke | contract | — | 0 | `maker-ipc/register.ts` |
| `maker:set-plugin-engine-prefs` | invoke | contract | — | 0 | `maker-ipc/pluginEnginesIpc.ts` |
| `maker:set-plugin-engine-remote-use` | invoke | contract | — | 0 | `maker-ipc/pluginEnginesIpc.ts` |
| `maker:set-session-model-pref` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:set-thinking-enabled` | invoke | contract | — | 0 | `maker-ipc/register.ts` |
| `maker:set-writable-dirs` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:settings:navigate` | invoke | C-两段式（窗口做界面动作，数据调 Host）（远程设置导航的设备请求来自后台，实际跳转在窗口） | — | 0 | `settingsNavigationIpc.ts` |
| `maker:shared-task` | invoke | A（设备互联与远程执行） | — | 0 | `device-link/sharedTaskIpc.ts` |
| `maker:side-chat:list:v1` | invoke | contract | — | 16 | `maker-ipc/fork.ts` 等 2 个文件 |
| `maker:side-chat:v1` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/fork.ts` |
| `maker:sidebar-tab-drag-preview:end` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `maker:sidebar-tab-drag-preview:start` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `maker:sidebar-tab-window:close-for-tab` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `sidebar-tab-window/ipc.ts` |
| `maker:sidebar-tab-window:focus` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `sidebar-tab-window/ipc.ts` |
| `maker:sidebar-tab-window:get-state` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 1 | `sidebar-tab-window/ipc.ts` |
| `maker:sidebar-tab-window:open` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `sidebar-tab-window/ipc.ts` |
| `maker:sidebar-tab-window:return-tab` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `sidebar-tab-window/ipc.ts` |
| `maker:silent-encrypted-retry:get` | invoke | contract | — | 4 | `bootstrap-electron.ts` |
| `maker:silent-encrypted-retry:reset` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:silent-encrypted-retry:set` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:steer` | invoke | legacy（旧版任务转向入口留作兼容，窗口现用 input:steer） | — | 0 | `maker-ipc/register.ts` |
| `maker:subagent-model-settings:get` | invoke | contract | — | 1 | `bootstrap-electron.ts` |
| `maker:subagent-model-settings:reset` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:subagent-model-settings:set` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `maker:subscription-accounts` | invoke | contract | — | 8 | `subscription-accounts/ipc.ts` 等 2 个文件 |
| `maker:subscription-pool:quota` | invoke | contract | — | 0 | `subscription-accounts/ipc.ts` 等 2 个文件 |
| `maker:switch-session-agent` | invoke | contract | — | 0 | `maker-ipc/sessionAgentSwitchHandler.ts` |
| `maker:sync-new-maker-draft` | event | W（窗口草稿与默认项归窗口，Host 默认值只经显式 apply 更新） | 窗口本地照常处理 | 4 | `maker-ipc/register.ts` |
| `maker:sync-provider-model-memory` | event | A（供应商与模型） | — | 1 | `maker-ipc/register.ts` |
| `maker:sync-session-model-pref` | event | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `maker-ipc/register.ts` |
| `maker:sync-worker-creation-prefs` | event | contract | — | 5 | `maker-ipc/workerCreationPrefsIpc.ts` 等 2 个文件 |
| `maker:team:end` | invoke | C-设备互联（两半已接通）（远端 transport 有该方法；MCP 直接走 endTeam。共享处理器由 Host 编排注册器装入设备路由；本机停止协作走 disableOrca。 见 apps/host/src/agent/orca-mcp.ts:128、apps/host/src/device-link.ts:1065、apps/host/src/agent/orca.ts:857、apps/desktop/src/main/maker-ipc/orcaTeamUiHandlers.ts:350、apps/host/src/main.ts:5261。） | — | 0 | `maker-ipc/orcaTeamUiHandlers.ts` |
| `maker:turn-change-set:apply` | invoke | A（任务、消息与输入队列） | — | 0 | `maker-ipc/register.ts` |
| `maker:turn-change-sets:get` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:turn-change-sets:list` | invoke | contract | — | 15 | `maker-ipc/register.ts` |
| `maker:usage:account` | invoke | contract | — | 7 | `maker-ipc/usageHandlers.ts` 等 2 个文件 |
| `maker:usage:claude-subscription` | invoke | contract | — | 6 | `maker-ipc/usageHandlers.ts` 等 2 个文件 |
| `maker:usage:codex-rate-limit-reset` | invoke | contract | — | 0 | `maker-ipc/usageHandlers.ts` 等 2 个文件 |
| `maker:usage:codex-rate-limits` | invoke | contract | — | 6 | `maker-ipc/usageHandlers.ts` 等 2 个文件 |
| `maker:usage:codex-reset-auto-use` | invoke | contract | — | 0 | `maker-ipc/usageHandlers.ts` 等 2 个文件 |
| `maker:usage:device-rows` | invoke | contract | — | 0 | `maker-ipc/usageHandlers.ts` 等 2 个文件 |
| `maker:usage:history` | invoke | contract | — | 1 | `maker-ipc/usageHandlers.ts` 等 2 个文件 |
| `maker:usage:model-pricing` | invoke | contract | — | 0 | `maker-ipc/usageHandlers.ts` |
| `maker:usage:model-pricing-v2` | invoke | contract | — | 1 | `maker-ipc/usageHandlers.ts` |
| `maker:usage:reference-model-pricing` | invoke | contract | — | 1 | `maker-ipc/usageHandlers.ts` |
| `maker:usage:subscription-capacity` | invoke | contract | — | 0 | `maker-ipc/usageHandlers.ts` 等 2 个文件 |
| `maker:usage:today` | invoke | contract | — | 0 | `maker-ipc/usageHandlers.ts` 等 2 个文件 |
| `maker:usage:xai-subscription` | invoke | contract | — | 0 | `maker-ipc/usageHandlers.ts` 等 2 个文件 |
| `maker:worker-permission-preference` | invoke | A（Orca） | — | 0 | `maker-ipc/workerCreationPrefsIpc.ts` |
| `maker:worker-roles:apply` | invoke | A（Orca） | — | 0 | `maker-ipc/workerCreationPrefsIpc.ts` |
| `maker:worker-roles:get` | invoke | A（Orca） | — | 0 | `maker-ipc/workerCreationPrefsIpc.ts` |
| `maker:worker:acknowledge-done` | invoke | A（Orca） | — | 0 | `maker-ipc/orcaWorkerControlHandlers.ts` |
| `maker:worker:archive` | invoke | A（Orca） | — | 0 | `maker-ipc/orcaWorkerControlHandlers.ts` |
| `maker:worker:create` | invoke | A（Orca） | — | 0 | `maker-ipc/orcaTeamUiHandlers.ts` |
| `maker:worker:dispatch-ui-assignment` | invoke | A（Orca） | — | 0 | `maker-ipc/orcaTeamUiHandlers.ts` |
| `maker:worker:idle` | invoke | C-设备互联（两半已接通）（Desktop 唯一的 idleWorker 动作传 done，实际发 acknowledge-done。手机不传 done，实际发 idle。Host 装配共享控制处理器；main 与 MCP 还直接使用 idleWorker 服务。 见 apps/desktop/src/renderer/features/cc-agent/hooks/useOrcaWorkerSelection.ts:271、apps/host/src/agent/orca.ts:892、apps/desktop/src/main/maker-ipc/orcaWorkerControlHandlers.ts:45、apps/host/src/device-link.ts:1065、apps/host/src/main.ts:5261。） | — | 0 | `maker-ipc/orcaWorkerControlHandlers.ts` |
| `maker:worker:list` | invoke | C-设备互联（两半已接通）（Host 已注册此名称，未找到产品端按此名称发起请求；手机 listWorkers 使用另一条 local-db 路由。底层成员查询有实际调用。 见 apps/host/src/device-link.ts:1065、apps/host/src/agent/orca.ts:857、apps/desktop/src/main/maker-ipc/orcaTeamUiHandlers.ts:323、apps/host/src/main.ts:5261。） | — | 0 | `maker-ipc/orcaTeamUiHandlers.ts` |
| `maker:worker:project-context` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:worker:project-label` | invoke | contract | — | 0 | `maker-ipc/register.ts` 等 2 个文件 |
| `maker:worker:switch-focus` | invoke | contract | — | 0 | `maker-ipc/orcaTeamUiHandlers.ts` 等 2 个文件 |
| `maker:worker:update` | invoke | contract | — | 0 | `maker-ipc/orcaWorkerControlHandlers.ts` 等 2 个文件 |
| `maker:working-status` | invoke | contract | — | 0 | `maker-ipc/workingStatus.ts` 等 2 个文件 |
| `maker:write-plan-file` | invoke | contract | — | 0 | `maker-ipc/plan-write.ts` 等 2 个文件 |
| `maker:xai-oauth:cancel` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `maker:xai-oauth:login` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `maker:xai-oauth:logout` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `media:cache-for-session` | invoke | contract | — | 0 | `lightboxMediaIpc.ts` 等 2 个文件 |
| `media:copy-png-to-clipboard` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `media:copy-to-clipboard` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `media:open-with-default-app` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `lightboxMediaIpc.ts` |
| `media:read-image-bytes` | invoke | B（窗口标注和邮件预览通过可信的桌面图片读取入口取得字节） | 窗口本地照常处理 | 0 | `lightboxMediaIpc.ts` |
| `media:save-as` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `lightboxMediaIpc.ts` |
| `menubar:get-state` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 2 | `menubar/ipc.ts` |
| `menubar:set-device-icon-prefs` | invoke | B（窗口外壳、窗口布局与多窗口） | 两次快照都未注册（按需注册或未走到） | 0 | `menubar/deviceIconsIpc.ts` |
| `menubar:set-enabled` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `menubar/ipc.ts` |
| `model-access:byok-retry` | invoke | contract | — | 0 | `model-access/byokIpc.ts` 等 2 个文件 |
| `model-access:byok-status` | invoke | contract | — | 0 | `model-access/byokIpc.ts` 等 2 个文件 |
| `model-access:get-status` | invoke | contract | — | 10 | `model-access/index.ts` |
| `model-access:retry` | invoke | contract | — | 0 | `model-access/index.ts` |
| `model-access:rotate` | invoke | A（供应商与模型） | — | 0 | `model-access/index.ts` |
| `model-favorites:host-changed` | event | R（主进程向界面要数据的回执协议：数据在界面本地存储，Host 要用需经窗口往返，先不排期） | — | 0 | `maker-ipc/modelFavoritesSync.ts` |
| `model-favorites:host-ready` | event | R（主进程向界面要数据的回执协议：数据在界面本地存储，Host 要用需经窗口往返，先不排期） | — | 1 | `maker-ipc/modelFavoritesSync.ts` |
| `model-favorites:host-reply` | event | R（主进程向界面要数据的回执协议：数据在界面本地存储，Host 要用需经窗口往返，先不排期） | — | 0 | `maker-ipc/modelFavoritesSync.ts` |
| `model-groups:apply-switch-offer` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `model-groups/ipc.ts` |
| `model-groups:bind-session` | invoke | contract | — | 0 | `model-groups/ipc.ts` |
| `model-groups:commit` | invoke | contract | — | 0 | `model-groups/ipc.ts` |
| `model-groups:decisions` | invoke | contract | — | 0 | `model-groups/decisionIpc.ts` |
| `model-groups:get` | invoke | contract | — | 0 | `model-groups/ipc.ts` |
| `model-groups:get-session-binding` | invoke | contract | — | 0 | `model-groups/ipc.ts` |
| `model-groups:resolve` | invoke | contract | — | 0 | `model-groups/ipc.ts` |
| `model-groups:route-note` | invoke | C-设备互联（两半已接通）（设备端注册并转给 Host HTTP 处理器。手机有实际写入，桌面同名展示方法写本机 messages。 见 apps/desktop/src/renderer/features/model-groups/remoteModelGroups.ts:534、apps/mobile/src/session/hostModelGroups.ts:805、apps/host/src/device-link.ts:1417、apps/host/src/service.mjs:426。） | — | 0 | `model-groups/ipc.ts` |
| `model-groups:set` | invoke | contract | — | 0 | `model-groups/ipc.ts` |
| `model-groups:switch-offer` | invoke | contract | — | 0 | `model-groups/ipc.ts` |
| `model-groups:unbind-session` | invoke | contract | — | 0 | `model-groups/ipc.ts` |
| `notification:clear-session-attention` | invoke | contract | — | 26 | `appBadgeService.ts` |
| `notification:mark-session-attention` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `appBadgeService.ts` |
| `notification:set-app-attention-count` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 28 | `appBadgeService.ts` |
| `notification:set-desktop-enabled` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 1 | `notificationService.ts` |
| `notification:show-session-event` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `notificationService.ts` |
| `open-with:list` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `open-with:open` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `page-zoom:in` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `page-zoom:out` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `page-zoom:reset` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `peek-file-header` | invoke | C-窗口本地（用户在本窗口选择或拖入的本机文件、本机进程监视：窗口直接处理，客户端模式下照常注册） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `performance-trace:command` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 1 | `performance-trace/index.ts` |
| `performance-trace:events` | event | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `performance-trace/index.ts` |
| `plugin-author:add-maintainer` | invoke | contract | — | 0 | `plugin-author/registerIpc.ts` 等 2 个文件 |
| `plugin-author:cancel-review` | invoke | contract | — | 0 | `plugin-author/registerIpc.ts` 等 2 个文件 |
| `plugin-author:department-members` | invoke | contract | — | 0 | `plugin-author/registerIpc.ts` 等 2 个文件 |
| `plugin-author:departments` | invoke | contract | — | 0 | `plugin-author/registerIpc.ts` 等 2 个文件 |
| `plugin-author:list-plugins` | invoke | contract | — | 0 | `plugin-author/registerIpc.ts` 等 2 个文件 |
| `plugin-author:lookup-colleagues` | invoke | contract | — | 0 | `plugin-author/registerIpc.ts` 等 2 个文件 |
| `plugin-author:maintainers` | invoke | contract | — | 0 | `plugin-author/registerIpc.ts` 等 2 个文件 |
| `plugin-author:plugin` | invoke | contract | — | 0 | `plugin-author/registerIpc.ts` 等 2 个文件 |
| `plugin-author:releases` | invoke | contract | — | 0 | `plugin-author/registerIpc.ts` 等 2 个文件 |
| `plugin-author:remove-maintainer` | invoke | contract | — | 0 | `plugin-author/registerIpc.ts` 等 2 个文件 |
| `plugin-author:review-updates` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `plugin-author/registerIpc.ts` |
| `plugin-author:search-colleagues` | invoke | contract | — | 0 | `plugin-author/registerIpc.ts` 等 2 个文件 |
| `plugin-author:update-plugin` | invoke | contract | — | 0 | `plugin-author/registerIpc.ts` 等 2 个文件 |
| `plugin-contributions:cancel` | invoke | legacy（GhostPluginPage 放弃预览用 discard，撤审另有 cancel-review。MCP 的 cancel 直接调 community.cancelContribution，不经过这个桌面 IPC。保留该服务。 见 apps/desktop/src/main/mcp-integrations/ghost.ts:2124、apps/desktop/src/renderer/features/plugin/GhostPluginPage.tsx:2005。） | — | 0 | `plugin-contributions/registerIpc.ts` |
| `plugin-contributions:cancel-review` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-contributions/registerIpc.ts` |
| `plugin-contributions:detail` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-contributions/registerIpc.ts` |
| `plugin-contributions:discard` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-contributions/registerIpc.ts` |
| `plugin-contributions:list` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-contributions/registerIpc.ts` |
| `plugin-contributions:mark-review-read` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-contributions/registerIpc.ts` |
| `plugin-contributions:prepare` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-contributions/registerIpc.ts` |
| `plugin-contributions:releases` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-contributions/registerIpc.ts` |
| `plugin-contributions:review-updates` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-contributions/registerIpc.ts` |
| `plugin-contributions:set-anonymity` | invoke | legacy（预载桥无窗口调用，处理器只调云端接口、不写本机：set-anonymity 发 PATCH 作者设置（plugin-contributions/api.ts:182），delete-my-review 发 DELETE 评价（plugin-market/api.ts:283）） | — | 0 | `plugin-contributions/registerIpc.ts` |
| `plugin-contributions:status` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-contributions/registerIpc.ts` |
| `plugin-contributions:submission` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-contributions/registerIpc.ts` |
| `plugin-contributions:submit` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-contributions/registerIpc.ts` |
| `plugin-market:add-source` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:author-usage` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `plugin-market:cached-server-icon` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:cancel-official-model-plugins` | invoke | contract | — | 0 | `plugin-market/registerIpc.ts` 等 2 个文件 |
| `plugin-market:consume-removal-notice` | invoke | A（插件、技能与 MCP） | — | 1 | `plugin-market/registerIpc.ts` |
| `plugin-market:delete-my-review` | invoke | legacy（预载桥无窗口调用，处理器只调云端接口、不写本机：set-anonymity 发 PATCH 作者设置（plugin-contributions/api.ts:182），delete-my-review 发 DELETE 评价（plugin-market/api.ts:283）） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:detail` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:git-preflight` | invoke | contract | — | 0 | `plugin-market/registerIpc.ts` 等 2 个文件 |
| `plugin-market:install` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:install-local-share` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:list-sources` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:local-icons` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:local-share-detail` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:lookup` | invoke | A（插件、技能与 MCP） | — | 1 | `plugin-market/registerIpc.ts` |
| `plugin-market:my-review` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:official-model-plugins` | invoke | contract | — | 0 | `plugin-market/registerIpc.ts` 等 2 个文件 |
| `plugin-market:pick-local-source` | invoke | C-两段式（窗口做界面动作，数据调 Host）（弹出系统选择框后写入后台数据：选择在窗口，结果归后台） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:prepare-local-share` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:prepare-share` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:put-my-review` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:query` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:recommendations` | invoke | A（插件、技能与 MCP） | — | 2 | `plugin-market/registerIpc.ts` |
| `plugin-market:refresh-source` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:release-local-share` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:remove-source` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:review-target` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:reviews` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-market:snapshot` | invoke | A（插件、技能与 MCP） | — | 4 | `plugin-market/registerIpc.ts` |
| `plugin-market:uninstall` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-market/registerIpc.ts` |
| `plugin-oauth:answer-input-picture` | invoke | A（账号与凭据） | — | 0 | `device-link/ipc.ts` |
| `plugin-oauth:assist` | invoke | A（账号与凭据） | — | 0 | `device-link/ipc.ts` |
| `plugin-oauth:device-code` | invoke | A（账号与凭据） | — | 0 | `device-link/ipc.ts` |
| `plugin-oauth:open-input-picture` | invoke | A（账号与凭据） | — | 0 | `device-link/ipc.ts` |
| `plugin-oauth:submit-connection` | invoke | A（账号与凭据） | — | 0 | `device-link/ipc.ts` |
| `plugin-oauth:submit-input` | invoke | A（账号与凭据） | — | 0 | `device-link/ipc.ts` |
| `plugin-oauth:submit-secret` | invoke | A（账号与凭据） | — | 0 | `device-link/ipc.ts` |
| `plugin-publisher:cancel` | invoke | legacy（预载公开 transferId 取消；窗口有发布、状态及确认流程。未见调用该取消桥；保留取消执行者。 见 apps/desktop/src/main/plugin-publisher/registerIpc.ts:62。） | — | 0 | `plugin-publisher/registerIpc.ts` |
| `plugin-publisher:resolve-confirm` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-publisher/registerIpc.ts` |
| `plugin-publisher:start-installed` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-publisher/registerIpc.ts` |
| `plugin-publisher:status` | invoke | A（插件、技能与 MCP） | — | 0 | `plugin-publisher/registerIpc.ts` |
| `process-monitor:subscribe` | invoke | C-窗口本地（用户在本窗口选择或拖入的本机文件、本机进程监视：窗口直接处理，客户端模式下照常注册） | 窗口本地照常处理 | 1 | `process-monitor/ipc.ts` |
| `process-monitor:terminate-agent` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `process-monitor/ipc.ts` |
| `process-monitor:unsubscribe` | invoke | C-窗口本地（用户在本窗口选择或拖入的本机文件、本机进程监视：窗口直接处理，客户端模式下照常注册） | 窗口本地照常处理 | 1 | `process-monitor/ipc.ts` |
| `profile:choose-avatar` | invoke | C-两段式（窗口做界面动作，数据调 Host）（弹出系统选择框后写入后台数据：选择在窗口，结果归后台） | — | 0 | `bootstrap-electron.ts` |
| `profile:get-state` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `profile:update` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `projects-root:choose` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `projects-root:get` | invoke | contract | — | 1 | `bootstrap-electron.ts` |
| `projects-root:reset` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `provider-group:command` | invoke | A（供应商与模型） | — | 16 | `provider-group/ipc.ts` |
| `provider-share:command` | invoke | A（供应商与模型） | — | 4 | `device-link/providerShareRuntime.ts` |
| `provider-share:export-roster` | invoke | C-两段式（窗口做界面动作，数据调 Host）（供应商与模型，但处理函数用到窗口 API：BrowserWindow.fromWebContents、dialog；窗口做界面动作，数据那一半调 Host） | — | 0 | `device-link/providerShareRuntime.ts` |
| `provider-share:read-received-notes` | invoke | A（供应商与模型） | — | 0 | `device-link/providerShareRuntime.ts` |
| `provider-share:set-received-note` | invoke | A（供应商与模型） | — | 0 | `device-link/providerShareRuntime.ts` |
| `quota-tray:event` | event | B（Windows 托盘额度面板：只属于面板窗口自身的事件（就绪、绘制、尺寸与收起），只有发出事件的那个面板窗口能收到） | 两次快照都未注册（按需注册或未走到） | 0 | `quota-overview/windowsPanel.ts` |
| `read-file-bytes` | invoke | C-窗口本地（用户在本窗口选择或拖入的本机文件、本机进程监视：窗口直接处理，客户端模式下照常注册） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `read-file-for-attachment` | invoke | C-窗口本地（用户在本窗口选择或拖入的本机文件、本机进程监视：窗口直接处理，客户端模式下照常注册） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `read-spreadsheet-preview` | invoke | C-窗口本地（用户在本窗口拖入或打开的本机文件：只做 stat 判断类型，或按敏感路径黑名单只读预览表格，与 read-file-bytes 同一读取方式） | 两次快照都未注册（按需注册或未走到） | 0 | `bootstrap-electron.ts` |
| `recording-audio:data` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/recordingAudio.ts` |
| `recording-audio:register` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/recordingAudio.ts` |
| `recording-audio:state` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/recordingAudio.ts` |
| `recording-preview:close` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/recordingPreview.ts` |
| `recording-preview:copy` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/recordingPreview.ts` |
| `recording-preview:failed` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/recordingPreview.ts` |
| `recording-preview:minimize` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/recordingPreview.ts` |
| `recording-preview:painted` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/recordingPreview.ts` |
| `recording-preview:ready` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/recordingPreview.ts` |
| `recording-preview:save` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/recordingPreview.ts` |
| `region-screenshot-editor:cancel` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/editor.ts` |
| `region-screenshot-editor:export` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/editor.ts` |
| `region-screenshot-editor:failed` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/editor.ts` |
| `region-screenshot-editor:minimize` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/editor.ts` |
| `region-screenshot-editor:painted` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/editor.ts` |
| `region-screenshot-editor:ready` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/editor.ts` |
| `region-screenshot-editor:set-translation-language` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/editor.ts` |
| `region-screenshot-pin:command` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/pins.ts` |
| `region-screenshot-pin:drag-move` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/pins.ts` |
| `region-screenshot-pin:drag-start` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/pins.ts` |
| `region-screenshot-pin:menu` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/pins.ts` |
| `region-screenshot-pin:opacity` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/pins.ts` |
| `region-screenshot-pin:painted` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/pins.ts` |
| `region-screenshot-pin:shell-ready` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/pins.ts` |
| `region-screenshot-pin:unlock-hover` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/pins.ts` |
| `region-screenshot-pin:zoom` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/pins.ts` |
| `region-screenshot:abandon` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:audio-read` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:audio-start` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:audio-stop` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:auto-scroll` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:cancel` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:compose-start` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 两次快照都未注册（按需注册或未走到） | 0 | `region-screenshot/compose.ts` |
| `region-screenshot:compose-take` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 1 | `region-screenshot/compose.ts` |
| `region-screenshot:copy-text` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:elements-at` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:export` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:focused` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:live-edit` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:live-frame` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:live-hold` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:live-save` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:live-start` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:painted` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:recording-controls` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:recording-preview` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:selection-start` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:set-translation-language` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `region-screenshot:shell-ready` | event | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `region-screenshot/index.ts` |
| `release-notes:fetch` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 2 | `bootstrap-electron.ts` |
| `release-notes:fetch-index` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `remote-desktop-viewer:channel-reply` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:clipboard` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:clipboard-sync` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:close` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:credential` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:fullscreen` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:ice` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:input-focus` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:link` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 两次快照都未注册（按需注册或未走到） | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:open` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:preferences` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:presented` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:ready` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:request` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:resize` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:resolution` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:safety` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop-viewer:state` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop-viewer/windows.ts` |
| `remote-desktop:capture-stop` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/index.ts` |
| `remote-desktop:channel-request` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/index.ts` |
| `remote-desktop:dismiss-permission-guide` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/index.ts` |
| `remote-desktop:enable` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/index.ts` |
| `remote-desktop:host-diagnostic` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 两次快照都未注册（按需注册或未走到） | 0 | `remote-desktop/index.ts` |
| `remote-desktop:host-input` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/index.ts` |
| `remote-desktop:host-reply` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/index.ts` |
| `remote-desktop:live-screen-frames` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/index.ts` |
| `remote-desktop:native-audio` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/index.ts` |
| `remote-desktop:native-frame` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/index.ts` |
| `remote-desktop:open-permission` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/index.ts` |
| `remote-desktop:permissions` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/index.ts` |
| `remote-desktop:register-host` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/index.ts` |
| `remote-desktop:state` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 246 | `remote-desktop/index.ts` |
| `remote-desktop:stop` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/index.ts` |
| `remote-desktop:view-heartbeat` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/index.ts` |
| `remote-desktop:windows-support` | invoke | B（本机屏幕截取、录制、远程桌面与本机隐私权限） | 窗口本地照常处理 | 0 | `remote-desktop/index.ts` |
| `remote-precreated-worktree-ledger:forget` | invoke | A（git 与工作树） | — | 0 | `remotePrecreatedWorktreeLedger.ts` |
| `remote-precreated-worktree-ledger:list` | invoke | A（git 与工作树） | — | 0 | `remotePrecreatedWorktreeLedger.ts` |
| `remote-precreated-worktree-ledger:register` | invoke | A（git 与工作树） | — | 0 | `remotePrecreatedWorktreeLedger.ts` |
| `renderer:log` | event | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 79 | `bootstrap-electron.ts` |
| `resource-usage-window:close` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `resource-usage-window/ipc.ts` |
| `resource-usage-window:open` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `resource-usage-window/ipc.ts` |
| `resource-usage-window:presentation-ready` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 1 | `resource-usage-window/ipc.ts` |
| `resource-usage-window:renderer-ready` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 1 | `resource-usage-window/ipc.ts` |
| `rsb-browser-bridge:capture-screenshot` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理 | 0 | `rsb-browser-bridge/ipc.ts` |
| `rsb-browser-bridge:capture-screenshot-data` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理 | 0 | `rsb-browser-bridge/ipc.ts` |
| `rsb-browser-bridge:force-kill` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理 | 0 | `rsb-browser-bridge/ipc.ts` |
| `rsb-browser-bridge:release` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理 | 0 | `rsb-browser-bridge/ipc.ts` |
| `rsb-browser-bridge:report` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理 | 0 | `rsb-browser-bridge/ipc.ts` |
| `rsb-browser-bridge:report-file-preview-opener` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 两次快照都未注册（按需注册或未走到） | 0 | `rsb-browser-bridge/ipc.ts` |
| `rsb-browser-bridge:set-active-session` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理 | 0 | `mcp-integrations/browser.desktop.ts` |
| `rsb-browser-bridge:set-foreground` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理 | 0 | `rsb-browser-bridge/ipc.ts` |
| `rsb-browser-bridge:snapshot` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理 | 1 | `rsb-browser-bridge/ipc.ts` |
| `rsb-browser-bridge:tab-op-result` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理 | 0 | `rsb-browser-bridge/renderer-bridge.ts` |
| `rsb-native-popup:claim` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理 | 0 | `rsb-browser-bridge/native-popup-surfaces.ts` |
| `rsb-native-popup:close` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理 | 0 | `rsb-browser-bridge/native-popup-surfaces.ts` |
| `rsb-native-popup:command` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理 | 0 | `rsb-browser-bridge/native-popup-surfaces.ts` |
| `rsb-native-popup:set-bounds` | invoke | B（图形能力，由窗口替 Agent 执行（平台 RPC）） | 窗口本地照常处理 | 0 | `rsb-browser-bridge/native-popup-surfaces.ts` |
| `rsb-window:presentation-ready` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `right-sidebar-window/ipc.ts` |
| `rsb-window:refresh-context` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `right-sidebar-window/ipc.ts` |
| `rsb-window:renderer-ready` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `right-sidebar-window/ipc.ts` |
| `safe-storage-read` | invoke | W（可信窗口按白名单解密本机凭据，不给 Host 第二个读取原始秘密的入口） | 窗口本地照常处理 | 1 | `bootstrap-electron.ts` |
| `safe-storage-remove` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `safe-storage-store` | invoke | A（账号与凭据） | — | 0 | `bootstrap-electron.ts` |
| `self-hosted-relay:command` | invoke | A（设备互联与远程执行） | — | 3 | `device-link/selfHostedRelayRuntime.ts` |
| `setup-migration:apply` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `setup-migration/register.ts` |
| `setup-migration:dismiss` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `setup-migration/register.ts` |
| `setup-migration:first-run-guide` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `setup-migration/register.ts` |
| `setup-migration:host-ready` | event | R（主进程向界面要数据的回执协议：数据在界面本地存储，Host 要用需经窗口往返，先不排期） | — | 1 | `setup-migration/rendererPrefsHost.ts` |
| `setup-migration:host-reply` | event | R（主进程向界面要数据的回执协议：数据在界面本地存储，Host 要用需经窗口往返，先不排期） | — | 0 | `setup-migration/rendererPrefsHost.ts` |
| `setup-migration:preview` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `setup-migration/register.ts` |
| `setup-migration:reload-resume` | invoke | W（可信主窗在重载前后存取一次导航意图；唯一变更是本窗口的 WeakMap，不触及 Host 和共享存储） | 两次快照都未注册（按需注册或未走到） | 0 | `setup-migration/register.ts` |
| `setup-migration:sources` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `setup-migration/register.ts` |
| `setup-migration:state` | invoke | C-两段式（窗口半段）（窗口读取实际执行设置迁移的向导状态，进度由同一服务送回发起窗口） | 窗口本地照常处理 | 2 | `setup-migration/register.ts` |
| `shared-task:account` | invoke | A（设备互联与远程执行） | — | 0 | `device-link/sharedTaskIpc.ts` |
| `shell:open-chatgpt-app` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `shell:open-external` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `shell:open-file-in-browser` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `shell:open-path` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `shell:show-item-in-folder` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `show-open-directory-dialog` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `sidebar-settings:apply-project-order` | invoke | W（窗口本地设置：窗口直接读写同一份 profile 文件，不经 Host） | 窗口本地照常处理 | 0 | `projectOrderStore.ts` |
| `sidebar-settings:claim-renderer-legacy-owner-sync` | event | 同步·本地（窗口读 profile：界面设置与首帧提示）（同步通道·界面设置：窗口本地读同一份 profile 文件） | 窗口本地照常处理 | 8 | `sidebarSettingsStore.desktop.ts` |
| `sidebar-settings:get-project-aliases` | invoke | contract | — | 0 | `localDb/ipc/projectAliases.ts` |
| `sidebar-settings:get-project-auto-icon` | invoke | contract | — | 0 | `localDb/ipc/projectAliases.ts` |
| `sidebar-settings:get-project-icon-image` | invoke | contract | — | 0 | `localDb/ipc/projectAliases.ts` |
| `sidebar-settings:get-project-order` | invoke | W（窗口本地设置：窗口直接读写同一份 profile 文件，不经 Host） | 窗口本地照常处理 | 8 | `projectOrderStore.ts` |
| `sidebar-settings:load-snapshot-sync` | event | 同步·本地（窗口读 profile：界面设置与首帧提示）（同步通道·界面设置：窗口本地读同一份 profile 文件） | 窗口本地照常处理 | 21 | `sidebarSettingsStore.desktop.ts` |
| `sidebar-settings:resolve-cached-project-auto-icon` | invoke | W（窗口本地设置：窗口直接读写同一份 profile 文件，不经 Host） | 两次快照都未注册（按需注册或未走到） | 0 | `localDb/ipc/projectAliases.ts` |
| `sidebar-settings:resolve-cached-project-icon-image` | invoke | W（窗口本地设置：窗口直接读写同一份 profile 文件，不经 Host） | 两次快照都未注册（按需注册或未走到） | 0 | `localDb/ipc/projectAliases.ts` |
| `sidebar-settings:save-pinned-order` | invoke | W（窗口本地设置：窗口直接读写同一份 profile 文件，不经 Host） | 窗口本地照常处理 | 0 | `sidebarSettingsStore.desktop.ts` |
| `sidebar-settings:set-main-view-hidden` | invoke | W（窗口本地设置：窗口直接读写同一份 profile 文件，不经 Host） | 窗口本地照常处理 | 0 | `sidebarSettingsStore.desktop.ts` |
| `sidebar-settings:set-project-hidden` | invoke | W（窗口本地设置：窗口直接读写同一份 profile 文件，不经 Host） | 窗口本地照常处理 | 0 | `sidebarSettingsStore.desktop.ts` |
| `sidebar-settings:set-project-info` | invoke | contract | — | 0 | `localDb/ipc/projectAliases.ts` |
| `sidebar-tab-window:adopt-tab` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `sidebar-tab-window/ipc.ts` |
| `sidebar-tab-window:get-assignment` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 1 | `sidebar-tab-window/ipc.ts` |
| `sidebar-tab-window:merge-back` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `sidebar-tab-window/ipc.ts` |
| `sidebar-tab-window:navigate-group-topic` | invoke | B（窗口外壳、窗口布局与多窗口） | 两次快照都未注册（按需注册或未走到） | 0 | `sidebar-tab-window/ipc.ts` |
| `sidebar-tab-window:presentation-ready` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `sidebar-tab-window/ipc.ts` |
| `sidebar-tab-window:renderer-ready` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 1 | `sidebar-tab-window/ipc.ts` |
| `sidebar-tab-window:teardown-done` | invoke | B（窗口外壳、窗口布局与多窗口） | 两次快照都未注册（按需注册或未走到） | 0 | `sidebar-tab-window/ipc.ts` |
| `skillhub:cancel-install` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:cancel-publish` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:compare-published` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:delete-published` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:get-folder-hash` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:get-my-depts` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:get-published-files` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:get-published-visibility` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:get-scan-status` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:get-snapshot-diff` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:get-usage-diagnosis-context` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:get-usage-summary` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:has-snapshot` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:import-local` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:info` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:install` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:list-categories` | invoke | contract | — | 1 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:list-children` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:list-market` | invoke | contract | — | 1 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:list-published-versions` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:list-user-teams` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:pick-destination` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:pick-local` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:publish` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:read-published-file` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:read-raw` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:read-sibling-file` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:read-skill` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:reconcile-mine-registry` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:registry:get-by-name` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:rename-local` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:retry-uninstall-cleanup` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:scan` | invoke | contract | — | 2 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:set-enabled` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:set-published-visibility` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:start-scan-poll` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:stop-scan-poll` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:sync` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:uninstall` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:unpublish-published` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:update-published` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:validate-frontmatter` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `skillhub:write-file` | invoke | contract | — | 0 | `skillhub/registerIpc.ts` 等 2 个文件 |
| `ssh-access:request` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `ssh-access/ipc.desktop.ts` |
| `ssh-device-hosts:request` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `ssh-access/ipc.desktop.ts` |
| `startup-gate:stalled` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `startup:consume-resume-interrupted-tasks` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 两次快照都未注册（按需注册或未走到） | 0 | `crash-diagnosis.ts` |
| `task-copy:request` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `task-migration/service.ts` |
| `task-export-directory:choose` | invoke | C-两段式（窗口做界面动作，数据调 Host）（弹出系统选择框后写入后台数据：选择在窗口，结果归后台） | — | 0 | `bootstrap-electron.ts` |
| `task-export-directory:get` | invoke | contract | — | 0 | `bootstrap-electron.ts` |
| `task-export-directory:reset` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `bootstrap-electron.ts` |
| `task-management:request` | invoke | A（未登记前缀，处理函数没有用到窗口 API） | — | 0 | `task-management/ipc.desktop.ts` |
| `telegramBot:check-session-auth` | invoke | A（伙伴与 IM） | — | 0 | `im/telegram/sessionAuth.ts` |
| `telegramBot:disconnect` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/telegram/index.ts` |
| `telegramBot:get-behavior` | invoke | A（伙伴与 IM） | — | 0 | `im/host.ts` |
| `telegramBot:get-persona` | invoke | A（伙伴与 IM） | — | 0 | `im/host.ts` |
| `telegramBot:get-status` | invoke | contract | — | 1 | `packages/lizi-im/src/telegram/index.ts` |
| `telegramBot:list-groups` | invoke | A（伙伴与 IM） | — | 0 | `im/host.ts` |
| `telegramBot:set-behavior` | invoke | A（伙伴与 IM） | — | 0 | `im/host.ts` |
| `telegramBot:set-config` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/telegram/index.ts` |
| `telegramBot:set-group-activation` | invoke | A（伙伴与 IM） | — | 0 | `im/host.ts` |
| `telegramBot:set-online` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/telegram/index.ts` |
| `telegramBot:set-persona` | invoke | A（伙伴与 IM） | — | 0 | `im/host.ts` |
| `terminal:create` | invoke | C-后台（终端 PTY：换窗口时不能断，网页和手机也要用（优先级低，放后面批次）） | — | 0 | `maker-ipc/terminal-handlers.ts` 等 2 个文件 |
| `terminal:dispose` | invoke | C-后台（终端 PTY：换窗口时不能断，网页和手机也要用（优先级低，放后面批次）） | — | 0 | `maker-ipc/terminal-handlers.ts` 等 2 个文件 |
| `terminal:get-default-shell-pref` | invoke | contract | — | 1 | `maker-ipc/terminal-handlers.ts` 等 2 个文件 |
| `terminal:list-available-shells` | invoke | contract | — | 1 | `maker-ipc/terminal-handlers.ts` 等 2 个文件 |
| `terminal:read` | invoke | C-后台（终端 PTY：换窗口时不能断，网页和手机也要用（优先级低，放后面批次）） | — | 0 | `maker-ipc/terminal-handlers.ts` 等 2 个文件 |
| `terminal:resize` | invoke | C-后台（终端 PTY：换窗口时不能断，网页和手机也要用（优先级低，放后面批次）） | — | 0 | `maker-ipc/terminal-handlers.ts` 等 2 个文件 |
| `terminal:restart` | invoke | C-后台（终端 PTY：换窗口时不能断，网页和手机也要用（优先级低，放后面批次）） | — | 0 | `maker-ipc/terminal-handlers.ts` 等 2 个文件 |
| `terminal:set-default-shell-pref` | invoke | C-后台（终端 PTY：换窗口时不能断，网页和手机也要用（优先级低，放后面批次）） | — | 0 | `maker-ipc/terminal-handlers.ts` 等 2 个文件 |
| `terminal:write` | invoke | C-后台（终端 PTY：换窗口时不能断，网页和手机也要用（优先级低，放后面批次）） | — | 0 | `maker-ipc/terminal-handlers.ts` 等 2 个文件 |
| `text-file:read-preview` | invoke | C-窗口本地（用户在本窗口选择或拖入的本机文件、本机进程监视：窗口直接处理，客户端模式下照常注册） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `theme:apply-vibrancy` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 10 | `bootstrap-electron.ts` |
| `theme:set-sidebar-width` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 3 | `bootstrap-electron.ts` |
| `toggle-fullscreen` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `update-auto-settings-get` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 1 | `updateService.ts` |
| `update-auto-settings-reset` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `updateService.ts` |
| `update-auto-settings-set` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `updateService.ts` |
| `update-channel-probe-beta` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `updateService.ts` |
| `update-channel-relaunch` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `updateService.ts` |
| `update-channel-settings-get` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 4 | `updateService.ts` |
| `update-channel-settings-reset` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `updateService.ts` |
| `update-channel-settings-set` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `updateService.ts` |
| `update-check-now` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `updateService.ts` |
| `update-check-startup` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `updateService.ts` |
| `update-get-status` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 9 | `updateService.ts` |
| `update-harness-prepare` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `updateService.ts` |
| `update-harness-relaunch` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `updateService.ts` |
| `update-move-to-applications` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `updateService.ts` |
| `update-relaunch` | event | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `updateService.ts` |
| `update-relaunch-auto` | invoke | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 0 | `updateService.ts` |
| `update-relaunch:blocking-activity` | invoke | contract | — | 0 | `relaunchBusyActivityIpc.ts` |
| `update-relaunch:blocking-summary` | invoke | contract | — | 0 | `relaunchBusyActivityIpc.ts` |
| `update-set-relaunch-theme` | event | B（桌面安装包自身：更新、版本、日志与诊断） | 窗口本地照常处理 | 5 | `updateService.ts` |
| `voice-conversation:audio` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:benchmark-run` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-conversation/index.ts` |
| `voice-conversation:call-command` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:call-publish` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 1 | `voice-conversation/index.ts` |
| `voice-conversation:call-status` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 1 | `voice-conversation/index.ts` |
| `voice-conversation:cancel-realtime-custom-voices` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-conversation/index.ts` |
| `voice-conversation:classify-exit` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:effective-config` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-conversation/index.ts` |
| `voice-conversation:end` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:finish-utterance` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:global-preference` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-conversation/index.ts` |
| `voice-conversation:interrupt` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:models` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:play-opening-greeting` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-conversation/index.ts` |
| `voice-conversation:preference` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:preview` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:promote-turn` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:read-preview` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:read-speech` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:realtime-custom-voices` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-conversation/index.ts` |
| `voice-conversation:realtime-models` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-conversation/index.ts` |
| `voice-conversation:realtime-question` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-conversation/index.ts` |
| `voice-conversation:set-companion-override` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-conversation/index.ts` |
| `voice-conversation:set-global-mode` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-conversation/index.ts` |
| `voice-conversation:set-global-opening-greeting` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-conversation/index.ts` |
| `voice-conversation:set-global-realtime` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-conversation/index.ts` |
| `voice-conversation:set-global-realtime-tier` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-conversation/index.ts` |
| `voice-conversation:set-global-speech` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-conversation/index.ts` |
| `voice-conversation:set-input-muted` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:set-preference` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:set-realtime-preference` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-conversation/index.ts` |
| `voice-conversation:speak` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:start` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:start-playback` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:stop-preview` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:submit-turn` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-conversation:voices` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-conversation/index.ts` |
| `voice-input:audio` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/index.ts` |
| `voice-input:audio-drain` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/index.ts` |
| `voice-input:benchmark-fixture-audio` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 1 | `voice-input/index.ts` |
| `voice-input:cancel` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 5 | `voice-input/index.ts` |
| `voice-input:consume-shortcut-recovery-failure` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 1 | `voice-input/global.ts` |
| `voice-input:data:get` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 1 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:data:migrate-legacy` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:dictionary-learning:advise` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/index.ts` |
| `voice-input:dictionary-learning:record-actions` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:dictionary-toast-close` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:dictionary-toast-show` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:dictionary:add-entry` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:dictionary:delete-candidate` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:dictionary:delete-entries` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:dictionary:edit-entry` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:dictionary:import-entries` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:dictionary:promote-candidate` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:dictionary:rename-entry` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:discard-press-prewarm` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-input/index.ts` |
| `voice-input:foreground-lightbox-state` | event | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-input/global.ts` |
| `voice-input:get-microphone-permission-cached` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 1 | `voice-input/microphonePermissionIpc.ts` |
| `voice-input:get-overlay-start-checks` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-input/index.ts` |
| `voice-input:get-readiness` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/index.ts` |
| `voice-input:get-readiness-cached` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/index.ts` |
| `voice-input:get-system-permissions` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 1 | `voice-input/index.ts` |
| `voice-input:get-system-permissions-cached` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 1 | `voice-input/index.ts` |
| `voice-input:global-overlay-close` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:global-overlay-drag-end` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:global-overlay-drag-move` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:global-overlay-drag-start` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:global-overlay-position-reset` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:global-overlay-ready` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:global-overlay-show-passive` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:global-paste` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:global-restore-target-focus` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:global-shortcut-claim` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:global-shortcut:set` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 14 | `voice-input/global.ts` |
| `voice-input:history:delete` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:history:get` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 1 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:history:get-for-refinement` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:history:record` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:history:record-async` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:history:update` | event | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:history:update-async` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:local-asr:cancel-download` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-input/local-asr/index.ts` |
| `voice-input:local-asr:download-model` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-input/local-asr/index.ts` |
| `voice-input:local-asr:get-status` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-input/local-asr/index.ts` |
| `voice-input:model-selection:get` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 2 | `voice-input/index.ts` |
| `voice-input:model-selection:reload` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/index.ts` |
| `voice-input:model-selection:set` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/index.ts` |
| `voice-input:modifier-shortcut-recording:start` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:modifier-shortcut-recording:stop` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:mute-system-audio` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/index.ts` |
| `voice-input:open-accessibility-settings` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:open-input-monitoring-settings` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:open-microphone-settings` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/index.ts` |
| `voice-input:open-settings` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:press-prewarm` | invoke | B（本机输入设备与语音） | 两次快照都未注册（按需注册或未走到） | 0 | `voice-input/index.ts` |
| `voice-input:prewarm` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 6 | `voice-input/index.ts` |
| `voice-input:request-input-monitoring-permission` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:request-microphone-permission` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/index.ts` |
| `voice-input:restore-system-audio` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/index.ts` |
| `voice-input:set-renderer-microphone-permission-verified` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/index.ts` |
| `voice-input:settings:update` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/VoiceInputDataStore.ts` |
| `voice-input:settings:update-shortcut` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/global.ts` |
| `voice-input:speaker:cancel-download` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/speaker/index.ts` |
| `voice-input:speaker:delete-profile` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/speaker/index.ts` |
| `voice-input:speaker:download-models` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/speaker/index.ts` |
| `voice-input:speaker:enroll` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/speaker/index.ts` |
| `voice-input:speaker:get-status` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 2 | `voice-input/speaker/index.ts` |
| `voice-input:start` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/index.ts` |
| `voice-input:stop` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/index.ts` |
| `voice-input:test-connection` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `voice-input/index.ts` |
| `wechatBot:authorize` | invoke | A（伙伴与 IM） | — | 0 | `im/index.ts` |
| `wechatBot:cancel-authorization` | invoke | A（伙伴与 IM） | — | 0 | `im/index.ts` |
| `wechatBot:choose-working-directory` | invoke | C-两段式（窗口做界面动作，数据调 Host）（弹出系统选择框后写入后台数据：选择在窗口，结果归后台） | — | 0 | `im/index.ts` |
| `wechatBot:get-channel-settings` | invoke | A（伙伴与 IM） | — | 1 | `im/index.ts` |
| `wechatBot:get-state` | invoke | A（伙伴与 IM） | — | 1 | `im/index.ts` |
| `wechatBot:reset-working-directory` | invoke | A（伙伴与 IM） | — | 0 | `im/index.ts` |
| `wechatBot:set-companion` | invoke | A（伙伴与 IM） | — | 0 | `im/index.ts` |
| `wechatBot:unbind` | invoke | A（伙伴与 IM） | — | 0 | `im/index.ts` |
| `wecomBot:disconnect` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/wecom/index.ts` |
| `wecomBot:get-status` | invoke | A（伙伴与 IM） | — | 1 | `packages/lizi-im/src/wecom/index.ts` |
| `wecomBot:reconnect` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/wecom/index.ts` |
| `wecomBot:registration-begin` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/wecom/index.ts` |
| `wecomBot:registration-cancel` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/wecom/index.ts` |
| `wecomBot:set-config` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/wecom/index.ts` |
| `wecomBot:set-lifecycle-announcement` | invoke | A（伙伴与 IM） | — | 0 | `packages/lizi-im/src/wecom/index.ts` |
| `wecomGroupNotification:clear` | invoke | A（伙伴与 IM） | — | 0 | `wecomGroupNotification.ts` |
| `wecomGroupNotification:get-state` | invoke | A（伙伴与 IM） | — | 2 | `wecomGroupNotification.ts` |
| `wecomGroupNotification:save-and-test` | invoke | A（伙伴与 IM） | — | 0 | `wecomGroupNotification.ts` |
| `wecomGroupNotification:set-enabled` | invoke | A（伙伴与 IM） | — | 0 | `wecomGroupNotification.ts` |
| `wecomGroupNotification:test` | invoke | A（伙伴与 IM） | — | 0 | `wecomGroupNotification.ts` |
| `window-behavior:get-linux-close-behavior` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `window-behavior:get-windows-close-behavior` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `window-behavior:linux-close-behavior-shown` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `window-behavior:set-linux-close-behavior` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `window-behavior:set-swallow-activation-click` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `window-behavior:set-windows-close-behavior` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `window-behavior:windows-close-behavior-shown` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `window-close` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `window-close-self` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `window-confirmation:answer` | invoke | B（窗口外壳、窗口布局与多窗口） | 两次快照都未注册（按需注册或未走到） | 0 | `mainConfirmation.ts` |
| `window-confirmation:ready` | event | B（窗口外壳、窗口布局与多窗口） | 两次快照都未注册（按需注册或未走到） | 0 | `mainConfirmation.ts` |
| `window-drag-move-start` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `windowManualDragIpc.ts` |
| `window-drag-move-stop` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `windowManualDragIpc.ts` |
| `window-exit-fullscreen` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `window-maximize` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `window-minimize` | event | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `bootstrap-electron.ts` |
| `window-sidebar-expansion` | invoke | B（窗口外壳、窗口布局与多窗口） | 窗口本地照常处理 | 0 | `sidebarWindowExpansionIpc.ts` |
| `worker-prefs:owner-scope-key` | event | 同步·本地（窗口读 profile：界面设置与首帧提示）（同步通道·界面设置：窗口本地读同一份 profile 文件） | 两次快照都未注册（按需注册或未走到） | 0 | `workerPrefsOwnerScopeIpc.ts` |
| `worklouder-codex:get-state` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 2 | `worklouder-codex/index.ts` |
| `worklouder-codex:open-input-monitoring-settings` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `worklouder-codex/index.ts` |
| `worklouder-codex:probe` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 2 | `worklouder-codex/index.ts` |
| `worklouder-codex:publish-tasks` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 6 | `worklouder-codex/index.ts` |
| `worklouder-codex:reset-settings` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `worklouder-codex/index.ts` |
| `worklouder-codex:set-layout-preview` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `worklouder-codex/index.ts` |
| `worklouder-codex:set-settings` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `worklouder-codex/index.ts` |
| `workspace:scan-at-resources` | invoke | legacy（旧工作区扫描入口保留在 Desktop） | — | 0 | `bootstrap-electron.ts` |
| `workspace:scan-slash-commands` | invoke | legacy（旧工作区扫描入口保留在 Desktop） | — | 0 | `bootstrap-electron.ts` |
| `worktree-recycle:control` | invoke | A（git 与工作树） | — | 0 | `bootstrap-electron.ts` |
| `worktree-recycle:list` | invoke | A（git 与工作树） | — | 1 | `bootstrap-electron.ts` |
| `worktree:branch-sync-status` | invoke | contract | — | 0 | `worktree/index.ts` 等 2 个文件 |
| `worktree:cancel-precreated` | invoke | contract | — | 0 | `maker-ipc/precreatedWorktreeDiscardHandler.ts` 等 2 个文件 |
| `worktree:checkout` | invoke | A（git 与工作树） | — | 0 | `worktree/index.ts` |
| `worktree:cleanup-candidates` | invoke | contract | — | 0 | `worktree/index.ts` 等 2 个文件 |
| `worktree:cleanup-idle` | invoke | A（git 与工作树） | — | 0 | `worktree/index.ts` |
| `worktree:create` | invoke | contract | — | 0 | `worktree/index.ts` 等 2 个文件 |
| `worktree:detect-cwd` | invoke | contract | — | 0 | `worktree/index.ts` 等 2 个文件 |
| `worktree:discard-precreated` | invoke | contract | — | 0 | `maker-ipc/precreatedWorktreeDiscardHandler.ts` 等 2 个文件 |
| `worktree:generate-name` | invoke | A（git 与工作树） | — | 0 | `worktree/index.ts` |
| `worktree:get-auto-cleanup-policy` | invoke | A（git 与工作树） | — | 0 | `worktree/index.ts` |
| `worktree:get-for-session` | invoke | contract | — | 2 | `worktree/index.ts` 等 2 个文件 |
| `worktree:list-all` | invoke | contract | — | 1 | `worktree/index.ts` 等 2 个文件 |
| `worktree:list-branches` | invoke | contract | — | 0 | `worktree/index.ts` 等 2 个文件 |
| `worktree:list-sparse-profiles` | invoke | contract | — | 0 | `worktree/index.ts` 等 2 个文件 |
| `worktree:open-multibox-ui` | invoke | B（原生对话框、剪贴板、系统外壳与通知） | 两次快照都未注册（按需注册或未走到） | 0 | `worktree/index.ts` |
| `worktree:provisioning:list` | invoke | contract | — | 0 | `worktree/index.ts` 等 2 个文件 |
| `worktree:provisioning:retry` | invoke | A（git 与工作树） | — | 0 | `worktree/index.ts` |
| `worktree:removal-preview` | invoke | contract | — | 0 | `worktree/index.ts` 等 2 个文件 |
| `worktree:restore-for-session` | invoke | contract | — | 0 | `worktree/index.ts` 等 2 个文件 |
| `worktree:restore-status` | invoke | contract | — | 15 | `worktree/index.ts` 等 2 个文件 |
| `worktree:reveal` | invoke | C-两段式（窗口做界面动作，数据调 Host）（在访达／资源管理器或系统浏览器里打开后台持有的内容） | — | 0 | `worktree/index.ts` |
| `worktree:set-auto-cleanup-policy` | invoke | A（git 与工作树） | — | 0 | `worktree/index.ts` |
| `worktree:storage-overview` | invoke | contract | — | 0 | `worktree/index.ts` 等 2 个文件 |
| `worktree:suggest-name` | invoke | contract | — | 0 | `worktree/index.ts` 等 2 个文件 |
| `worktree:sync-branch` | invoke | A（git 与工作树） | — | 0 | `worktree/index.ts` |
| `worktree:workspace-clutter-summary` | invoke | contract | — | 0 | `worktree/index.ts` 等 2 个文件 |
| `xbox-gamepad:get-state` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 4 | `xbox-gamepad/index.ts` |
| `xbox-gamepad:probe` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 4 | `xbox-gamepad/index.ts` |
| `xbox-gamepad:reset-settings` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `xbox-gamepad/index.ts` |
| `xbox-gamepad:set-layout-preview` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `xbox-gamepad/index.ts` |
| `xbox-gamepad:set-settings` | invoke | B（本机输入设备与语音） | 窗口本地照常处理 | 0 | `xbox-gamepad/index.ts` |
