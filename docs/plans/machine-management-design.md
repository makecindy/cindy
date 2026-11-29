# 远程使用的电脑：按需了解情况与负载收尾（设计草稿）

> 状态：提案 / 参考，尚未实现；不代表维护者排期或发布承诺。产品方向（把「远程管理我们的机器、了解机器情况」
> 做进 Cindy，按需了解、没人看时不增加负担）已由用户认可；同事身份、默认开关、可见范围、规则范围与保留上限
> 已于 2026-11-29 由用户裁决；「只结束 Cindy 开出来的进程」的安全原则于 2026-11-30 确认。见第 1.5、1.6 节。
> 核对日期：2026-11-30。Cindy 源码基线：`1ea66e14a7`（origin/main）。
> 相关规则：[核心产品原则](../product-rules/core-product-principles.md)、[Cindy 的机器](../product-rules/cindy-machines.md)、
> [共享任务](../product-rules/shared-task-mode.md)、[消息来源](../product-rules/message-source.md)、
> [普通任务闲置释放](../claude-idle-release.md)、[客户端读取与轮询性能](../dev-rules/engineering-conventions.md#8-客户端数据读取与扫描性能)、
> [远程连接与手机版适配](../dev-rules/remote-and-mobile-adaptation.md)、[跨端协议兼容](../dev-rules/protocol-compatibility.md)。

## 1. 问题与目标

### 1.1 起因

一台共享给同事远程使用的 Mac Studio（同事通过 Cindy 远程控制 / 远程任务在上面跑任务），负载失控时只能靠机器主人
手写的定时脚本收拾：每小时在一份拷出来的工具副本里跑 `xdt_load.py reap`，关掉闲置超过 20 分钟的 XDT2 编辑器预览窗口
和没有编辑器的玩法服，并把重进程降到 nice 10。这个脚本暴露了三类问题：

1. **项目规则被拷走后会坏。** 脚本只拷了 `xdt_load.py` 一个文件，上游新增同目录模块后 `ModuleNotFoundError`，
   当天的收尾全部失效且没人知道。领域规则应当在项目的当前 checkout 里原样调用，不复制。
2. **通用部分每台机器重写一遍。** 「谁启动的进程」「任务结束或人走了之后怎么收」「关之前告诉正在用的人」
   「主人能看到谁在用、占多少」与具体项目无关，却只能写在个人脚本里，也做不到提醒和按人归属。
3. **情况不透明。** 远程的人看不到这台机器现在忙不忙、自己占了多少；主人看不到是谁的任务把机器跑满。

### 1.2 目标

- 远程使用者和机器主人都能在 Cindy 里（桌面、手机、远程桌面端）**按需**看到这台机器的情况：整机负载、
  谁在用、各自占多少、自己启动了哪些进程。
- 机器主人在这台机器的设置里定规则（闲置多久关、远程任务的优先级、同时运行上限），Cindy 记录每个任务 /
  使用者启动的进程，在任务结束、闲置或人离开后按规则收尾；关之前提醒正在用的人，并允许保留。
- 项目只声明领域规则（这类进程怎么列出、怎么判断闲置、怎么安全关闭），Cindy 在当前 checkout 里直接调用。
- 主人能手动结束任何 **Cindy 开出来的**进程（定义见第 1.6 节）；使用者能结束自己的。
- 用了这个功能之后，机器主人可以删掉 `reap-hourly.sh` 这类定时脚本，负载控制效果不低于原脚本。

### 1.3 非目标

- 不做通用的系统进程管理器：任何「结束进程」都只限 Cindy 开出来的进程（第 1.6 节）。项目报告但不是 Cindy 开出来的实例
  （例如主人在终端里手动开的编辑器）只显示、最多提醒；机器上其他与 Cindy 无关的进程只计入整机负载。两者都不能在 Cindy 里结束。
- 不替 Agent 做资源决策（[Cindy 的机器](../product-rules/cindy-machines.md) §1、§2）：不写死「最多几个」给 Agent，
  只暴露情况；第 5 节的并发上限是**机器主人设的预算**，属于该文档允许由宿主执行的「用户设的预算」。
- 不改变任务连续性：远程端断开不等于任务结束，运行中的回合与后台工作永远不被收尾策略打断（第 6.3 节）。
- 不新增「把电脑借给同事」之类的新身份（第 1.5 节决策 1）。

### 1.4 对照产品原则七问

| 问题 | 回答 |
| --- | --- |
| 帮用户完成什么真实工作 | 共享一台机器给多人用时，不再手写脚本控制负载；出问题时能看到是谁、占多少，并当场处理 |
| 是否增加门槛 | 默认零配置可看；项目规则由项目维护者写一次，主人确认后闲置收尾即默认生效，所有人受益；主人可随时关闭 |
| 通用连接还是具体流程 | 进程归属、按需采集、收尾与提醒、权限是通用能力进 Core；「XDT 预览窗口怎么算闲置」是项目流程，留在项目仓库 |
| Core / Skill / 插件 | 归属、生命周期、权限、多端状态属于 Core 的任务生命周期与故障隔离；领域判断以**项目声明**承担（第 7 节），不进 Core 代码 |
| 富交互是否用插件 | 不需要：查看与收尾是宿主状态，与现有「资源用量」面板、设备详情同属宿主界面 |
| 多端连续 | 桌面先行，手机和远程桌面端同一份视图模型与权限语义；按需租用，离开即停 |
| 状态、影响与可停止 | 收尾前提醒、可保留；主人结束他人进程时通知对方；所有自动收尾有记录可查 |

### 1.5 已定决策（2026-11-29 用户裁决）

| # | 问题 | 决定 | 影响的章节 |
| --- | --- | --- | --- |
| 1 | 同事以什么身份使用这台电脑 | 沿用**共享任务访客**，不新增身份。放宽访客权限：访客能查看这台电脑的运行情况（范围按决策 3），并能管理自己启动的进程与项目资源（结束、保留） | 4.1、4.2、8、10；需改写的现有规则见 8.4 |
| 2 | 自动收尾默认开还是关 | **默认开启**：项目声明经主人确认生效后，闲置收尾即生效；主人可在设置里关闭。关闭前仍提醒使用者并可保留 | 4.3、5、7.4、10 |
| 3 | 远程同事能看到什么 | 远程同事（访客）只看**整机汇总和自己的明细**；主人能看到所有人 | 4.2、8.1 |
| 4 | 规则作用于谁 | **项目资源规则对所有人生效，包括主人**：主人在 Cindy 任务里开的照样管，Cindy 之外手动开的不管（2026-11-30 按决策 6 收窄）；「任务结束后清理残留进程」默认只针对远程使用者，主人可扩大到自己 | 5、6.2 |
| 5 | 保留有没有上限 | 不限次数、每次 1 小时；主人可整体关闭保留功能 | 5、6.4 |
| 6 | 什么能被结束（2026-11-30 用户确认的安全原则） | 只读查看照常；任何结束进程（自动收尾、主人手动、访客结束自己的）都**只限 Cindy 开出来的进程**；项目报告但不是 Cindy 开出来的实例只显示、最多提醒，绝不自动关，也不提供结束操作；标记是每任务随机令牌，必须与 Cindy 自己的启动台账核对一致才认领 | 1.6、3、4、5、6、7.3、8、10 |

### 1.6 安全原则：只结束 Cindy 开出来的进程

- **只读查看没有风险**，整机负载、项目报告的实例照常显示（权限按第 8.1 节）。
- **「Cindy 开出来的进程」**只有三种，缺一个条件都不算：
  1. Cindy 直接启动并登记进启动台账的进程（Agent 运行时、Agent 的 shell / 终端工具作业、远程执行器 shell、Pi 子代理、ACP 引擎、调度器脚本）；
  2. 上述进程的子进程树（PPID 链未断）；
  3. 脱离了进程树、但带着 Cindy 启动时注入的**本任务令牌**、并通过台账核对的进程（覆盖 `setsid` / `start_new_session` 启动的 XDT watcher 等），核对规则见第 6.1 节。
- **结束操作只作用于这三种进程**：自动收尾、主人手动结束、访客结束自己的、Agent 释放自己的，全都一样。
- **项目报告但不是 Cindy 开出来的实例**（例如主人在终端里手动开的编辑器）：只在面板显示，标明「不是 Cindy 开的，Cindy 不会关闭它」；
  闲置超过阈值时最多在面板里提示，绝不自动关，也**不提供结束按钮**，主人自己也不行。
  不为主人保留「二次确认后结束」的例外，理由是：主人本来就能在自己的终端里关它；Cindy 一旦能结束自己没开出来的进程，
  就等于要靠项目脚本的判断去碰 Cindy 无法证明来源的进程，这条边界比少点一次按钮更重要。
- 改变优先级（renice）同样只作用于 Cindy 开出来的进程。

## 2. 现状调研

### 2.1 可直接复用

| 能力 | 位置 | 现状 | 本设计怎么用 |
| --- | --- | --- | --- |
| 整机状态（按需读） | [`machineStatus.ts`](../../packages/device-link/src/machineStatus.ts)、[`localStatusCore.ts`](../../apps/desktop/src/main/machines/localStatusCore.ts)、[`localStatus.ts`](../../apps/desktop/src/main/machines/localStatus.ts)、[`directory.ts`](../../apps/desktop/src/main/machines/directory.ts)；Host 侧 [`machine-status.ts`](../../apps/host/src/platform/machine-status.ts) | `maker:machine:status` 只在 `list_machines` 调用时问一次：CPU（200ms 采样）、内存（macOS 取 `vm_stat`）、磁盘、空闲秒数、电源、`runningTasks` 计数；走后台链路，不让对方进入受控状态；字段容错解析，加可选字段对旧版兼容；共享任务访客被拒 | 整机负载直接复用；视图在它之上加「按使用者」切片 |
| 本机进程监控（按需采样） | [`process-monitor/ipc.ts`](../../apps/desktop/src/main/process-monitor/ipc.ts)、[`sampler.ts`](../../apps/desktop/src/main/process-monitor/sampler.ts)、[`agent-scan.ts`](../../apps/desktop/src/main/process-monitor/agent-scan.ts)、[`shared/processMonitor.ts`](../../apps/desktop/src/shared/processMonitor.ts)；界面 [`ResourceUsageBody.tsx`](../../apps/desktop/src/renderer/features/right-sidebar/plugins/resource-usage/ResourceUsageBody.tsx) | 只有面板订阅时 2 秒采样一次，订阅清零即停；按 Agent 根进程汇总整棵子树 CPU / 内存并带任务标题；可结束整棵树，执行前重新扫描并校验父进程、路径标记、`instanceId` | 这就是「按需采集」的现成样板；扩展为按使用者聚合并开放受限的远程投影 |
| 安全杀树 | [`safe-posix-process-tree.ts`](../../apps/desktop/src/main/process-monitor/safe-posix-process-tree.ts)、[`claude-orphan-reaper.ts`](../../apps/desktop/src/main/claude-orphan-reaper.ts)、[`scheduler-host/proc-util.ts`](../../apps/desktop/src/main/scheduler-host/proc-util.ts) | 先逐层 SIGSTOP 再 SIGKILL，防 pid 复用误杀；Windows 用 `taskkill /T` | 收尾与手动结束统一走这里 |
| Agent 进程登记表 | [`codex-process-registry.ts`](../../apps/desktop/src/main/process-monitor/codex-process-registry.ts)（Host 也复用） | 内存中的 pid →{kind, role, sessionId, instanceId}；Claude、Codex、Pi 登记，Codex app-server 多任务共享故 `sessionId` 为空 | 扩成通用进程台账的一个来源 |
| 任务结束即清理的绑定 | [`terminalToolAccess.ts`](../../apps/desktop/src/main/terminal/terminalToolAccess.ts)、[`hostTerminalService.ts`](../../apps/desktop/src/main/terminal/hostTerminalService.ts) | Agent `terminal_*` 作业按 `[owner, generation, 'task', sessionId]` 归属，任务 `closed` 时 dispose；现有唯一一处「任务结束就杀进程」 | 作为台账「按任务 scope 绑定生命周期」的写法模板 |
| 闲置释放骨架 | [`claudeIdleReleaseWatcher.ts`](../../apps/desktop/src/main/maker-ipc/claudeIdleReleaseWatcher.ts)、[`piIdleReleaseWatcher.ts`](../../apps/desktop/src/main/maker-ipc/piIdleReleaseWatcher.ts)、[`orcaIdleReleaseWatcher.ts`](../../apps/desktop/src/main/maker-ipc/orcaIdleReleaseWatcher.ts)；Host [`idle-release.ts`](../../apps/host/src/agent/idle-release.ts) | 释放的是 Agent 运行时（任务可续），不管任务启动的其他进程；放行条件（运行中、后台工作、待答问题……）完整 | 复用其「任务是否真的空闲」判据作为收尾前置条件；不复用其 60 秒常驻定时器 |
| 进程优先级与并发 | [`agent-process-priority.ts`](../../apps/desktop/src/main/agent-process-priority.ts)、[`agent-resource-settings-store.ts`](../../apps/desktop/src/main/maker-host/agent-resource-settings-store.ts)、[`AgentResourceSection.tsx`](../../apps/desktop/src/renderer/components/settings/AgentResourceSection.tsx)、`maker-host/index.ts` 的 `createCommandConcurrencyGate`、[`toolchain-thread-cap.ts`](../../apps/desktop/src/main/maker-host/toolchain-thread-cap.ts) | 全局（不分使用者）：`processPriority` 非 normal 时每 15 秒扫进程表重设 nice；`maxConcurrentCommands` 限 Bash 并发 | 设置页扩展出「远程使用者」一档；优先级改为启动时设定、由子进程继承，不再需要轮询 |
| 「谁在控制本机」 | [`subscriptions.ts`](../../apps/desktop/src/main/device-link/subscriptions.ts) `getControlControllers` → `DeviceLinkState.controlledBy`；[`ControlledBanner.tsx`](../../apps/desktop/src/renderer/features/remote-device/ControlledBanner.tsx)、菜单栏 [`panelController.ts`](../../apps/desktop/src/main/quota-overview/panelController.ts) | 只含同账号控制端的设备名 | 作为「使用者」来源之一 |
| 跨账号使用者 | 共享任务 [`sharedTaskHost.ts`](../../apps/desktop/src/main/device-link/sharedTaskHost.ts)（成员身份服务端核实，可移除）；供应商分享 [`runHost.ts`](../../apps/desktop/src/main/remote-agent/host/runHost.ts) `activeControllers` | 各管各的，有身份、可撤销 | 统一进「使用者」视图 |
| 消息与任务的来源盖章 | [消息来源](../product-rules/message-source.md)：`agentMeta.sourceDevice`、`sharedTaskAuthor` | 由宿主按认证身份盖章，仅用于展示 | 把任务归到使用者（展示用；权限仍按认证身份判定） |
| 按需租用模式 | [`quota-overview/service.ts`](../../apps/desktop/src/main/quota-overview/service.ts) 的 `acquire`（本机面板持有）/ `lease`（远程请求租用一段时间） | 无人持有、租约到期即停止收集 | 远程查看沿用同一租用模型 |
| 项目文件声明 + 主人确认 | [`project-automation-loader.ts`](../../apps/desktop/src/main/scheduler-host/project-automation-loader.ts)（`.cindy/automations/schedules.json`，整文件 sha256，变化后 `import-required`，主人确认后应用） | 项目声明自动化的先例 | 第 7 节的声明文件沿用同一信任流程 |
| 在 checkout 里跑命令 | [`script-runner.ts`](../../apps/desktop/src/main/scheduler-host/script-runner.ts)（`buildScriptEnv` 过滤凭据、超时整树杀）、[`pre-run-hook.ts`](../../apps/desktop/src/main/scheduler-host/pre-run-hook.ts)（cwd = 工作目录，退出码约定，输出截断） | 执行器成熟 | 项目命令执行器复用其环境过滤、超时与杀树 |
| 设备详情页 | 桌面 [`MyDevicesPanel.tsx`](../../apps/desktop/src/renderer/components/settings/MyDevicesPanel.tsx)、[`RemoteControlSection.tsx`](../../apps/desktop/src/renderer/components/settings/RemoteControlSection.tsx)；手机 [`DeviceManagementList.tsx`](../../apps/mobile/src/device-link/DeviceManagementList.tsx)、`apps/mobile/app/devices/manage/[deviceId].tsx` | 只有静态信息（型号、内存 GB、系统、版本、在线 / 忙碌） | 加「运行情况」区块，打开时才取数 |

### 2.2 缺口

1. **没有统一的进程台账。** ACP 插件引擎（[`acpHostCore.ts`](../../apps/desktop/src/main/maker-host/acpHostCore.ts)）不登记 pid；
   内置终端（[`ptyManager.ts`](../../apps/desktop/src/main/terminal/ptyManager.ts)）、远程执行器 shell（[`remote-agent/executor/shell.ts`](../../apps/desktop/src/main/remote-agent/executor/shell.ts)）、
   Pi 子代理（[`pi-subagent-runs.ts`](../../packages/maker-core/src/agents/pi/pi-subagent-runs.ts)）、调度器脚本都不在资源面板里；Codex 无法按任务归属。
2. **任务结束不收拾孙进程。** 关闭、归档、闲置释放只结束 Agent 运行时；SDK abort 只杀直接子进程。
   `setsid` / `start_new_session` 脱离进程树的进程（XDT 的 `xdt_load.py watch` 正是这样启动）按 PPID 无法认领，
   退出时的 [`codex-tool-tree-reaper.ts`](../../apps/desktop/src/main/codex-tool-tree-reaper.ts) 注释写明了这一点。
3. **没有「使用者」这个维度。** `controlledBy` 只有同账号设备名；共享任务访客、供应商分享受邀者、远程桌面查看者分散在各自模块；
   进程与负载不能按人汇总，也没有「结束某人的全部任务」入口。
4. **远程看不到。** 进程监控只认本机可信渲染进程（`assertTrustedAppRendererEvent`），不在 device-link 白名单；
   手机完全不调用 `maker:machine:status`；Node Host 没有进程采样与结束通道。
5. **项目不能声明进程规则。** `.cindy/automations/schedules.json` 只能声明 Agent 任务，脚本只能挂成 `preRunHook`；
   没有「列出 / 判断闲置 / 关闭」语义；Node Host 拒绝 script、`preRunHook` 与项目自动化（`apps/host/src/agent/scheduler.ts` 的 `unsupportedScheduleFeature`）。
   插件（`ghost.json` 的 `node` 能力）可以写常驻进程做这件事，但它装在机器上，不跟随 checkout。
6. **没有任务结束 / 断开的生命周期挂点**供项目或策略使用；唯一的近似是插件的 `task-state` 订阅。
7. **现有优先级调整是常驻扫描**（开启后每 15 秒扫一次进程表），且不区分使用者。

## 3. 按需采集原则

### 3.1 三件事，三种节奏

| 工作 | 什么时候发生 | 没人看、没规则时的开销 |
| --- | --- | --- |
| **查看**（整机负载、按使用者汇总、进程明细） | 只在有人打开查看界面并持有租约时采样 | 零：无定时器、不扫进程表、不跑项目命令 |
| **记账**（谁启动了哪个进程） | 只在 Cindy 自己启动进程或进程退出时写一笔；不扫描 | 只有事件本身，与现在启动进程的成本同量级 |
| **执行规则**（闲置收尾、任务结束收尾） | 由事件触发并按截止时间唤醒，不固定轮询；主人没开规则或台账里没有可收尾对象时完全不运行 | 零 |

### 3.2 查看：租约驱动

- 本机界面（资源用量面板、设置里的「这台电脑」卡片）打开时 `acquire`，关闭、隐藏或卸载时释放，遵守
  [工程约定 §8.3](../dev-rules/engineering-conventions.md#83-隐藏离屏卸载后停止读取和轮询)：隐藏面板、未激活页签、最小化窗口都不算使用者。
- 远程端（另一台桌面、手机、远程桌面浮窗）每次读取带一个 15 秒租约；页面可见时每 5 秒读一次并续租，离开页面、
  App 进后台、连接断开就不再续租，被控端最迟 15 秒后停止采样。
- 被控端只有**一个**采样器，所有查看者共用同一份快照（快照最多 2 秒旧）；多个控制端同时看不会让采样翻倍
  （[§8.6](../dev-rules/engineering-conventions.md#86-收到变化通知后的重读)「多个控制端会各触发一次，能复用对端已有的结果就不要每次重算」）。
- 一次读取只返回界面需要的字段：整机三项、使用者列表（人、任务数、CPU、内存）、当前展开那一项的明细；
  不返回完整命令行，不嵌入图标。
- 项目资源（如 XDT 预览窗口）的「闲置多久」只在查看者展开项目资源时调用项目的 `list` 命令取一次，之后按租约每 30 秒最多一次，
  因为项目命令通常比 `ps` 贵。

### 3.3 记账：事件驱动

- Cindy 启动 Agent 运行时、终端作业、远程执行器 shell、Pi 子代理、ACP 引擎、调度器脚本时，在同一个启动点登记一笔，
  并向子进程环境注入该任务的随机令牌（`CINDY_OWNER_TAG`，每个任务一个，见第 6.1 节）；令牌签发与对应的启动记录同时写进台账。
  进程退出事件到来时注销。人手动操作的内置终端页签不注入令牌（第 6.1 节）。
- 台账只在启动和退出时写，常驻内存；为崩溃恢复落一个小文件，按「一个在途写入 + 一个最新待写值」合并
  （[§8.2](../dev-rules/engineering-conventions.md#82-读路径和轮询路径禁止写界面触发的写入要有界)），读路径从不写盘。

### 3.4 执行规则：按截止时间唤醒

- 任务结束、任务闲置释放、使用者断开、主人改规则这几个事件，给受影响的对象算出**下一次需要检查的时刻**，
  只排一个最早到期的计时器；计时器到点处理完再按剩余对象重排，没有对象就不排。
- 项目资源的闲置检查用项目 `list` 命令返回的 `idleSeconds` 推算截止时间：阈值 20 分钟、当前已闲置 12 分钟，
  就在 8 分钟后再看一次，而不是每分钟问一次。只有存在 **Cindy 开出来的**这类实例时才排计时器；最后一个这样的实例消失即停。
  项目报告的非 Cindy 实例从不触发计时器、提醒推送或项目命令，只在有人查看或顺路检查时显示状态。
- **首次发现靠资源创建事件**：已确认声明的项目在创建实例后调用 Cindy 提供的本机 `resource-created <资源 id> <pid>` 通知入口；
  Cindy 先按第 6.1 节认领这个 pid，成功后才调用该资源的 `list`，核对实例全部 pid、读取闲置状态并排首次截止时间。
  长期运行的脚本在稍后才创建窗口时也由创建窗口的代码发此事件；普通进程启动、面板关闭或任务仍在运行都不触发项目 `list`。
  通知只触发发现，不赋予调用方认领或结束权限；创建通知丢失时不凭猜测扫描，下一次查看或相关任务生命周期事件再补查。
  XDT 接入时由 `xdt_load.py` 在 watcher / 玩法服创建成功后发通知。没有资源创建事件且无人查看时，项目命令调用为零。
- `idleSeconds` 是必填的非负秒数。阈值大于 0 时，只用它算截止时间和复核；阈值为 0 时，项目还必须返回 `idle`，
  且仅在 `idle: true` 时进入收尾。实例仍活着而未达阈值时，按剩余时间重排；0 分钟规则下 `idle: false` 没有可推算的变化时间，
  项目须在状态变为 `idle: true` 时发 `resource-changed <资源 id> <pid>` 事件，Cindy 验证认领后再调 `list`。不为这类状态增加周期轮询。
- 优先级不轮询：远程使用者的任务在**启动时**就以主人设定的 nice 启动，子孙进程自然继承；只有项目声明「这类进程启动后会自己改回优先级」
  时，才在该资源的检查点对 Cindy 开出来的实例顺带重设一次。现有全局 `processPriority` 的 15 秒扫描保持原样，不扩大。

### 3.5 如何验证不增加负担

每阶段验收都包含以下项，结果写进 PR：

1. **静止基线**：功能可用、主人关闭了自动收尾（或没有已确认的项目声明）、无人查看，空跑 1 小时。断言：进程表扫描 0 次、项目命令 0 次、新增定时器 0 个
   （单测用假时钟断言 `setInterval` / `setTimeout` 未被调用；真机用 debug 计数日志统计 `ps` 子进程启动次数）。
2. **默认开启但无对象**：自动收尾保持默认开启、项目声明已确认，但没有 Cindy 开出来的项目资源实例和待收尾的残留进程：结果与基线相同。
   因为默认开启，这一项是最常见的状态，必须测。主人在终端手动开着几个编辑器时同样必须为零：非 Cindy 实例不触发任何检查。
3. **有对象**：开启项目资源规则、开着 2 个 Cindy 任务里打开的预览窗口，核对每次项目 `list` 都由创建 / 状态变化事件、
   到期复核或用户查看触发；没有这些事件时，1 小时内不新增调用，远低于每小时 60 次的轮询。
   另验收长任务运行中途创建窗口：创建事件后首次 `list` 与截止时间均出现；资源从未创建时，项目命令调用仍为零。
   0 分钟规则从 `idle: false` 变为 `idle: true` 时只由变化事件触发复核，不出现周期查询。
4. **查看结束即停**：打开面板 / 手机页面 → 关闭，断言最迟 15 秒后采样停止；两个控制端同时看，采样次数与一个时相同。
5. **真机对照**：在共享 Mac Studio 上对比功能上线前后 Cindy 主进程的平均 CPU 与唤醒次数（活动监视器「能耗影响」或 `powermetrics`），
   无人查看时差异在测量误差内。

## 4. 角色与使用流程

### 4.1 角色

| 角色 | 是谁 | 判定依据 |
| --- | --- | --- |
| **机器主人** | 这台电脑上登录 Cindy 的账号；在本机操作，或从同账号且已开启远程控制的设备操作 | 现有远程控制准入（`remoteControlEnabled` + 未撤销） |
| **远程使用者（同事）** | 用自己的账号、以**共享任务访客**身份在这台电脑上跑任务的同事（决策 1）。供应商分享的受邀者只有 Agent 进程在这台电脑上，作为只读的负载来源列出，不适用项目资源与残留进程规则 | 共享任务成员身份由服务端核实（`sharedTaskHost.ts`），每次请求复核成员资格 |
| **Agent** | 上述任一角色任务里的 Agent | 普通任务里与主人同权（[能力同权](../product-rules/agent-user-parity.md)）；共享任务里访客能驱动它、也能看到它的输出，所以不论谁触发，一律只有访客范围：整机汇总 + 本共享任务的明细 |

同账号的另一台设备（例如主人自己的 MacBook）算机器主人，但在「按使用者」视图里按**设备**单独成行，便于看出「是我在公司那台跑的」。
共享任务的房主就是这台电脑的主人（任务在房主的电脑上运行），所以「主人 / 访客」与「房主 / 访客」一一对应。

### 4.2 远程使用者（共享任务访客）

访客看不到主人账号的设备列表，入口因此放在**共享任务**里，而不是设备详情。

**桌面**

1. 打开主人共享给自己的任务，任务页顶部的「运行于 某某的电脑」标识旁出现「运行情况」入口（入口本身不取数）。
2. 点开后右侧栏「运行情况」开始取数（租约开始），内容只有两部分（决策 3）：
   - **整机汇总**：CPU、可用内存、磁盘，以及「这台电脑上共有 N 个任务在运行」，不列其他人的名字、任务或负载拆分；
   - **我的明细**：我的回合让 Cindy 开出来的全部进程与项目资源（第 1.6 节），按共享任务分组（一个访客可能加入了同一主人的多个共享任务），
     每项显示 CPU、内存、闲置时长与收尾状态，如「XDT2 预览窗口 · 已闲置 12 分钟 · 8 分钟后自动关闭」。
3. 对自己的进程或项目资源可以「结束」，对即将被收尾的自己的资源可以「保留 1 小时」（主人关闭了保留时不显示）。
4. 关闭侧栏、切走或隐藏窗口，取数停止。

「我的」按第 6.1 节认领与归属：先必须是 Cindy 开出来的，再看是哪条消息触发的回合开的，由我的消息触发的算我的；
房主触发的回合启动的进程归房主，访客看不到明细。项目报告但不是 Cindy 开出来的实例不归任何访客，访客只在整机汇总里感受到它的负载。

**收尾提醒**：自己的资源即将被规则关闭时，在**该共享任务的时间线**里出现一条宿主提示卡（「这台电脑的主人设置了闲置 20 分钟自动关闭，
XDT2 预览窗口将在 5 分钟后关闭」，按钮「保留 1 小时」「现在关闭」）。卡片对房主和访客都可见，但按钮只对资源的归属人（和主人）可用；
同时按通知设置推送到归属人在线的设备（复用[通知操作](../product-rules/notification-actions.md)）。被关闭后卡片更新为结果，并写明如何重新打开。

**手机**：手机访客在共享任务页的同一位置进入「运行情况」，信息层级、文案与操作与桌面一致；页面可见时续租，App 进后台停止。
提示卡与桌面同源渲染。

主人自己从同账号设备（另一台电脑、手机、远程桌面浮层）查看时走设备详情入口，见第 4.3 节。

### 4.3 机器主人

1. **本机查看**：现有「资源用量」面板增加「按使用者」分组（默认）与「按任务」分组切换；每个使用者一行（头像 / 设备名、任务数、CPU、内存），
   展开到任务、进程、项目资源。项目报告但不是 Cindy 开出来的实例单列一组「Cindy 之外打开的」，显示闲置时长与「不是 Cindy 开的，Cindy 不会关闭它」，
   没有结束按钮（第 1.6 节）。只在面板打开时采样（沿用现状）。菜单栏面板已有的「正在被远程控制」指示补上人数，点击打开资源用量面板。
2. **远程查看**：主人从自己的手机或另一台电脑打开这台电脑的设备详情（桌面 `MyDevicesPanel`、手机 `apps/mobile/app/devices/manage/[deviceId].tsx`），
   新增的「运行情况」区块打开时才取数，看到的内容与本机一致，包括所有访客（决策 3）；查看共享电脑的远程桌面时，浮层按钮可展开同一份
   「运行情况」（复用同一组件）。页面可见时续租，离开或 App 进后台即停。
3. **手动结束**：对任一使用者的、Cindy 开出来的任务进程或项目资源点「结束」，确认框写明对象、所属使用者和影响（「会关闭某某的 XDT2 预览窗口，
   未保存的编辑可能丢失」）。也可「结束此人在这台电脑上的全部进程」（不删任务、不撤销其访问；撤销访问沿用原有入口）。
   被结束的使用者在对应任务里收到「机器主人结束了……」的提示。
4. **确认项目声明**：项目里新增或修改了 `.cindy/resources.json` 后，按现有项目自动化的确认方式展示声明内容。确认页写明
   「确认后，在 Cindy 任务里打开、闲置超过 N 分钟的 XDT2 预览窗口会在提醒使用者后自动关闭，对所有人生效，包括你自己；
   你在 Cindy 之外手动打开的不会被关闭」（决策 2、4、6），主人确认即生效，不需要再去设置里打开。
5. **调整或关闭规则**：自动收尾默认开启；主人可在这台电脑的设置里调阈值、关闭保留，或整体关闭自动收尾（第 5 节）。
   确认页和资源用量面板都提供「收尾规则」直达入口。
6. **查看收尾记录**：设置里「最近的自动收尾」列出最近 50 条（时间、对象、使用者、原因、是否被保留），便于确认规则效果。

### 4.4 Agent

- `list_machines` 保持轻量，不变。新增一个 helper 顶层工具 `machine_usage`（与 `list_machines` 并列，[cindy-machines](../product-rules/cindy-machines.md) §3 要求多机器基础能力放一级），
  返回指定电脑的运行情况，范围按第 4.1 节；Agent 可以释放**自己任务**让 Cindy 开出来的资源，不能结束他人的进程，也不能结束 Cindy 之外的实例。共享任务里 `list_machines`
  仍按原规则拒绝（访客不能经 Agent 看到账号下的机器），`machine_usage` 只能查询任务所在的这台电脑。
- Agent 碰到主人设的并发上限时如实报告「这台电脑的主人限制了同时运行 N 个远程任务，现在已满」，不静默排队。

## 5. 设置项

位置：桌面「设置 → 通用」现有的 Agent 资源区块（`AgentResourceSection`）下方，新增「远程使用这台电脑」小节；只在本机或主人从同账号设备
远程打开设置时可改，远程使用者不可见。手机端的主人远程设置按桌面先例在后续阶段跟进。写法遵守[设置页规范](../design-rules/settings-pages.md)与
[配置契约](../dev-rules/configuration-and-overrides.md)（默认值与覆盖分离，只存显式覆盖）。

| 设置 | 选项 | 默认 | 说明 |
| --- | --- | --- | --- |
| 自动收尾 | 开 / 关 | **开**（决策 2） | 总开关。开启时，项目声明经主人确认后其闲置规则即生效；关闭时以下收尾规则都不运行，也不排任何计时器 |
| 项目资源闲置 | 跟随项目声明 / 自定义分钟数 | 跟随项目声明（XDT 为 20 分钟） | 覆盖项目声明的默认闲置阈值。**对所有人在 Cindy 任务里开出来的实例生效，包括主人自己**（决策 4），不提供只管远程的选项；Cindy 之外打开的实例永不自动关闭（决策 6） |
| 任务结束后清理残留进程 | 立即 / 5 分钟后 / 30 分钟后 / 不清理 | 5 分钟后 | 远程使用者的任务真正空闲（第 6.3 节）后，结束它留下的进程 |
| 也清理我自己任务的残留进程 | 开 / 关 | 关（决策 4） | 打开后「任务结束后清理残留进程」也作用于主人自己（含同账号其他设备）发起的任务 |
| 人离开后收尾 | 30 分钟 / 2 小时 / 不收尾 | 2 小时 | 访客在这台电脑上的共享任务都没有在线连接超过此时长，提前检查他的项目资源与已空闲任务的残留进程；运行中的任务不受影响 |
| 收尾前提醒 | 1 / 5 / 15 分钟 | 5 分钟 | 提醒后等待多久再关；关闭前一定提醒（决策 2），不提供「不提醒」 |
| 允许使用者保留 | 允许 / 不允许 | 允许（决策 5） | 不限次数，每次延长 1 小时；每次保留都写进主人可见的收尾记录。不允许时提醒卡只有「现在关闭」和倒计时 |
| 远程任务优先级 | 正常 / 低（nice 10）/ 最低（后台） | 低 | 远程使用者的任务启动时即以此优先级运行，子进程继承；主人自己的任务沿用上方全局设置 |
| 远程任务同时运行上限 | 不限 / 数值 | 不限 | 主人设的预算；超出时新回合等待并告知原因，不拒绝已在运行的 |
| 每人同时运行上限 | 不限 / 数值 | 不限 | 同上，按使用者计 |

默认开启对升级用户的影响：项目资源规则要等主人确认某个项目的 `.cindy/resources.json` 才有对象；残留进程清理默认只管远程使用者，
没有共享任务访客的电脑上不会有对象。所以升级后什么都不做的用户不会有任何进程被关闭，也没有新增的后台开销（第 3.5 节第 2 项）。无论设置如何，Cindy 之外打开的进程都不会被关闭。

高级覆盖文件沿用 `claude-idle-release.json` 的写法：`<userData>/machine-usage-policy.json`，只存显式覆盖，扫描与收尾边界读取，无需重启。

## 6. 进程归属与收尾策略

### 6.1 认领与归属

认领回答「这是不是 Cindy 开出来的、能不能结束」，归属回答「它算谁的」。只有认领成功的进程才有归属，才可能被结束（第 1.6 节）。

台账记录：`{pid, 启动时间, 来源, taskId, user, 令牌}`；令牌表另记 `{令牌, taskId, 签发时间, 状态}`。`pid + 启动时间` 防止 pid 复用误认。

**认领**按以下顺序判定：

1. **Cindy 直接启动**：Agent 运行时、Agent 的 shell / `terminal_*` 工具作业、远程执行器 shell、Pi 子代理、ACP 引擎、调度器脚本，在启动点登记。
   Codex app-server 多任务共享，改为按 Codex 工具调用的子进程（已有 `reapCodexToolTreesSync` 的识别）归到发起的线程 / 任务。
2. **进程树**：已认领进程的子孙进程（PPID 链未断）归同一任务，复用 `collectDescendantPids`；检查时按 `pid + 启动时间` 核对每一级，子进程启动时间不得早于父进程。
3. **任务令牌**（覆盖 `setsid`、双 fork、`start_new_session` 脱离进程树的进程，例如 XDT 的 `xdt_load.py watch`）：
   - 每个任务签发一个 128 位随机令牌，签发即写入令牌表；Cindy 启动该任务的进程时把它注入环境变量 `CINDY_OWNER_TAG`，子孙进程继承。
   - 认领一个脱离进程树的进程必须**同时**满足：
     ① 令牌是 Cindy 自己从该进程环境里读到的（macOS `ps -E`、Linux `/proc/<pid>/environ`），不采信项目命令输出或远程请求里报告的令牌；
     ② 令牌在令牌表中存在，且对应任务在台账里有直接启动记录；
     ③ 进程启动时间晚于令牌签发时间，且落在该任务至少有一个已登记进程存活的时间段内（脱离的进程只能是在 Cindy 进程活着时派生出来的）；
     ④ 进程与 Cindy 属于同一系统用户。
   - 效果：外部进程随便写一个 `CINDY_OWNER_TAG`，令牌不在令牌表里，无效；128 位令牌猜不中；拿已结束任务的旧令牌、在窗口外启动的进程，无效。
   - 令牌不显示在界面、不写日志、不进远程投影；执行项目命令时从环境里剔除。
   - 边界：同一系统用户的程序理论上能读到别的进程的环境并复制令牌。这在防护模型之外（同一用户本来就能结束这些进程）；令牌防的是
     外部进程被意外认领或靠伪造认领，不作为跨用户的安全凭证。
   - 读不到环境时不认领（宁可不管，不误杀）。Windows 后续用 Job Object 承担，首期 Windows 只支持 1、2。
4. **项目报告的实例**：项目 `list` 返回的实例，只有当它的**全部** `pids` 都按 1–3 认领、且属于同一任务时，才算 Cindy 开出来的实例；
   任何一个 pid 认领不了，整个实例就是「Cindy 之外的实例」，只显示、最多提醒。项目报告的 `cwd` 只用于界面分组，不参与认领。
5. 其余进程只计入整机负载，标为「这台电脑上的其他程序」。

人手动操作的内置终端页签（`ptyManager`）不注入令牌、不算 Cindy 开出来的：在那里手动开的程序和在系统终端里开的没有区别。

**归属**：已认领的进程归到启动它的任务，任务再映射到发起者（本机主人 / `sourceDevice` 对应的同账号设备 / `sharedTaskAuthor` 对应的访客 / 供应商分享受邀者）。
共享任务里多人发言时，任务归房主，进程按触发该回合的消息作者归属；展示两者。

### 6.2 收尾对象分级

| 对象 | 例子 | 能否被规则收尾 | 能否手动结束 |
| --- | --- | --- | --- |
| 运行中的回合与后台工作 | Agent 正在执行、`run_in_background` 作业、待答问题、Goal | **永不** | 能（归属人或主人） |
| 已空闲任务的残留进程（Cindy 开出来的） | 任务结束后留下的 `npm run dev`、模拟器、带令牌的脱离 watcher | 按「任务结束后清理残留进程」；默认只针对远程使用者的任务，主人打开「也清理我自己任务的残留进程」后才包括主人 | 能 |
| 项目资源中 Cindy 开出来的实例 | Cindy 任务里打开的 XDT2 预览窗口、无编辑器的玩法服 | 按「项目资源闲置」，以项目判断为准，与任务是否空闲无关；**对所有人生效，包括主人在 Cindy 任务里开的**；项目标 `protected` 的除外 | 能 |
| 项目报告但不是 Cindy 开出来的实例 | 主人在终端里手动开的编辑器 | **永不**；超过阈值时只在面板标出「已闲置超过 N 分钟」 | **不能**，不提供结束按钮（第 1.6 节） |
| 其他与 Cindy 无关的进程 | 浏览器、系统服务 | **永不**，只计入整机负载 | 不能 |
| Agent 运行时本身 | Claude / Codex / Pi / ACP 进程 | 沿用现有[闲置释放](../claude-idle-release.md)，本设计不改 | 沿用现有资源用量面板 |

### 6.3 「任务真正空闲」判据

直接复用闲置释放的放行条件：没有运行中的回合、排队 / 恢复中的输入、待答交互、后台任务、唤醒续跑、`hasLiveBackgroundWork` 报告的引擎工作；
Orca、伙伴、未完成的 Goal、定时任务绑定的任务按其既有生命周期，不由本策略收尾残留进程。判据缺失（事实读不到）时推迟，不收尾。

### 6.4 收尾流程

1. 到达截止时间 → 复核：对象仍存在、仍按第 6.1 节认领成功（项目资源实例的全部 pid）、归属未变、仍满足条件
   （项目资源再调一次 `list`：阈值大于 0 时确认 `idleSeconds` 仍超阈值；阈值为 0 时确认 `idle: true`；两种情况都须未 `protected`）。
   认领失败的对象直接移出收尾队列，只显示。
2. 一定先提醒 → 在归属任务的时间线发提醒卡并推送给归属人（Cindy 开出来的对象一定有归属任务）。Cindy 之外的实例不发提醒卡、不推送，只在面板标出。
   进入等待（默认 5 分钟）。期间归属人或主人点「保留」则把截止时间后推 1 小时并记录，不限次数（主人关闭保留时没有此按钮）；
   对象重新活跃（闲置时间归零）则取消。
3. 等待结束再复核一次 → 执行关闭：项目资源调项目的 `release` 命令，`{ids}` 只放刚复核通过的实例。退出码 `4` 表示项目认为此刻关闭不安全：
   不发 SIGTERM / SIGKILL，5 分钟后重新执行第 1 步；这属于安全暂缓，不计入失败后的 30 分钟抑制。其他非成功退出或超时也不发结束信号，
   如实记录失败，交给项目命令或主人处理。普通残留进程不走项目 `release`，先 SIGTERM，宽限 10 秒后才走 `safe-posix-process-tree` 强制结束。
   越界检查：`release` 前后各取一次 Cindy 之外实例的 pid（复用复核时那次 `list`，加一次 `release` 后的 `list`），若有 Cindy 之外的实例在
   `release` 期间消失，记为「项目命令越界」，暂停这份声明的自动收尾并提示主人，直到声明重新确认。
4. 更新提醒卡为结果，写收尾记录。项目命令除退出码 `4` 之外的失败（其他非成功退出、超时）如实记录原因，同一对象 30 分钟内不重试，下一次事件或主人手动操作时再试。

使用者断开：不结束任何运行中的东西；「人离开后收尾」到期时只是把他的项目资源与已空闲任务的残留进程**提前**纳入检查。
Cindy 退出：沿用现有退出清理（Claude 孤儿、Codex 工具树），新增 Pi / ACP 树；台账中「任务结束后清理残留进程」已到期但未处理的对象在下次启动时处理。

## 7. 项目声明：闲置判断与关停命令

### 7.1 放在哪

项目仓库里的 `.cindy/resources.json`，与已有的 `.cindy/automations/schedules.json`、`.cindy/plugins.json` 同级。
Cindy 读取**主人在 Cindy 里登记的项目目录**（主 checkout）里的这份文件，并在该 checkout 里执行命令；
同一项目的各个 worktree 启动的资源都由这份声明管理。不拷贝任何文件，项目更新后下次调用即生效。

### 7.2 声明格式草案（version 1）

```json
{
  "version": 1,
  "resources": [
    {
      "id": "xdt-preview",
      "label": { "zh-CN": "XDT2 编辑器预览窗口", "en": "XDT2 editor preview window" },
      "list": {
        "argv": ["python3", "-B", "LizUGC/Tools/xdt_load.py", "status", "--cindy"],
        "timeoutSeconds": 20
      },
      "release": {
        "argv": ["python3", "-B", "LizUGC/Tools/xdt_load.py", "reap", "--only", "{ids}"],
        "timeoutSeconds": 60,
        "graceful": true
      },
      "idle": { "defaultMinutes": 20 },
      "priority": { "nice": 10, "reapply": true },
      "platforms": ["darwin"]
    },
    {
      "id": "xdt-game-server",
      "label": { "zh-CN": "XDT 玩法服（没有编辑器）", "en": "XDT game server without editor" },
      "list": { "argv": ["python3", "-B", "LizUGC/Tools/xdt_load.py", "status", "--cindy", "--kind", "server"] },
      "release": { "argv": ["python3", "-B", "LizUGC/Tools/xdt_load.py", "reap", "--only", "{ids}"] },
      "idle": { "defaultMinutes": 0 }
    }
  ]
}
```

字段约定：

- `id`：kebab-case，项目内唯一；`label` 至少一种语言，界面按当前语言回退。
- `list.argv` / `release.argv`：**参数数组，不经 shell**；`argv[0]` 按 PATH 解析解释器或为 checkout 内相对路径；
  其余相对路径必须解析在 checkout 内。`{ids}` 展开为逗号分隔的实例 ID（只允许 `[A-Za-z0-9._:-]`）。
- `timeoutSeconds`：`list` 默认 20、`release` 默认 60，上限 300；超时整树结束并记失败。
- `idle.defaultMinutes`：项目建议的闲置阈值；`0` 表示「`list` 报告的 `idle` 为真即可收尾」（如没有编辑器的玩法服），主人可在设置里覆盖。
- `priority`（可选）：这类进程应运行的 nice 值；`reapply` 为真时在检查点对 `nice` 低于该值的实例重设一次。
- `platforms`（可选）：不匹配时整条忽略并在确认页注明。
- 未知字段忽略，便于后续扩展；`version` 不认识时整份不生效并提示升级 Cindy。

### 7.3 命令输出协议 `cindy-resources/1`

`list` 在 stdout 输出一个 JSON 对象（上限 256 KiB；日志写 stderr）：

```json
{
  "protocol": "cindy-resources/1",
  "instances": [
    {
      "id": "pid:48211",
      "title": "LizUGC/Projects/Racing",
      "pids": [48211, 48230],
      "cwd": "/Users/x/Code/XD/xdt-worktrees/racing-fix",
      "idleSeconds": 735,
      "idle": false,
      "protected": false,
      "protectedReason": null,
      "cpuPercent": 85.0,
      "rssBytes": 6442450944
    }
  ]
}
```

- `idleSeconds` 必填，须为非负数；`idle` 在 `idle.defaultMinutes` 为 `0` 时也必填，并由项目在状态变化时发送 `resource-changed` 事件。
  `protected` 为真（例如 XDT 的批处理、主 checkout、`XDT_PREVIEW_KEEP=1`）时 Cindy 永不自动收尾，只允许手动。
- `pids` 必填，是认领的依据：Cindy 自己逐个按第 6.1 节核对，全部认领成功才是 Cindy 开出来的实例。项目不报告、Cindy 也不采信任何「这是谁开的」字段；
  `cwd` 只用于界面分组。`cpuPercent`、`rssBytes` 可选，缺省时由 Cindy 按 `pids` 汇总。
- `list` 应报告这类资源的**全部**实例（包括 Cindy 之外打开的），Cindy 据此在面板显示，并用于第 6.4 节的越界检查。
- `release` 只能关闭 `{ids}` 指定的实例，不得自行挑选其他实例；Cindy 不使用「由项目自己决定关哪些」的调用方式（例如不带 `--only` 的 `reap`）。
- `release` 退出码：0 = 已关闭；3 = 对象已不存在（视为成功）；4 = 此刻不安全关闭（如正在保存，Cindy 5 分钟后复核并重试，不发送结束信号）；其他 = 失败（不发送结束信号）。
  stdout 可选输出 `{"protocol":"cindy-resources/1","released":["pid:48211"]}`。

对 XDT 而言，现有 `xdt_load.py status --json` 已含 pid、闲置、CPU、内存、nice、批处理标记，`reap` 已有闲置判断与安全退出，
需在 xdt 仓库增加 `--cindy` 输出适配、`reap --only` 参数，以及创建 watcher / 玩法服和 0 分钟规则状态变化时的本机资源事件；
原 `reap-hourly.sh` 的「降到 nice 10」由 `priority` 承担（只作用于 Cindy 开出来的实例）。
`xdt_load.py watch` 以 `start_new_session=True` 启动、脱离了进程树，但会继承环境变量，因此带着任务令牌，按第 6.1 节第 3 条认领。
与原脚本的差别：原脚本会关掉机器上所有闲置的预览窗口，接入后 Cindy 之外手动打开的窗口只显示、不关闭（决策 6）。

### 7.4 信任与执行环境

- **确认**：沿用项目自动化的流程：Cindy 读到新的或变化的 `.cindy/resources.json`（整文件 sha256），在主人本机界面展示声明原文与将要执行的命令，
  主人确认后生效；自动收尾默认开启，确认即意味着闲置规则开始执行（决策 2），确认页必须写明这一点、「对包括你在内的所有人在 Cindy 任务里开出来的实例生效」（决策 4）以及「Cindy 之外手动打开的不会被关闭」（决策 6）。
  确认只能在本机或主人的同账号设备上进行，远程使用者和 Agent 不能代为确认。伙伴自己的项目沿用免确认例外，但其闲置规则同样默认生效。
- **信任范围（本设计的取舍）**：确认的是「这个项目的这些命令」，不锁定被调用脚本的内容；项目更新脚本不需要重新确认，这正是不再拷文件的意义，
  与现有 `schedules.json` 的 `preRunHook` 一致。声明文件本身变化必须重新确认。
- **在哪个 checkout 执行**：只在主人登记的项目目录执行，不在任务 worktree 里执行，远程使用者修改自己 worktree 里的脚本不影响收尾命令；
  远程使用者本来就能在同一系统用户下执行命令，这条约束防的是「借收尾命令在主人的时机执行」，不是权限提升。
- **执行环境**：复用 `buildScriptEnv` 过滤凭据；从环境中剔除 `CINDY_OWNER_TAG` 与其他 Cindy 令牌；以当前系统用户、nice 10 运行；stdout / stderr 截断后进入收尾记录，不进模型、不进推送。
- **Node Host**：Host 侧同样读取并执行（与 Desktop 共用 core，按[架构原则](../dev-rules/architecture-invariants.md)用 `*.desktop.ts` 装配、工厂端口注入）；
  Host 没有本机确认界面，首期由主人在同账号 Desktop 上远程确认，未确认前不执行。

## 8. 权限与安全

### 8.1 谁能看什么

决策 3：访客只看整机汇总和自己的明细；主人能看到所有人。

| 信息 | 机器主人（本机或同账号设备） | 共享任务访客 | Agent |
| --- | --- | --- | --- |
| 整机 CPU / 内存 / 磁盘、运行中任务总数 | 是 | 是（只读汇总） | 普通任务同主人；共享任务同访客 |
| 使用者列表（名字、设备、任务数、负载） | 是，所有人 | 否：不显示其他人的名字，也不拆分其他人的负载 | 普通任务同主人；共享任务否 |
| 自己的进程与项目资源明细（Cindy 开出来的） | 是 | 是（按第 4.2 节的归属） | 本任务的 |
| 项目报告但不是 Cindy 开出来的实例 | 是，单列「Cindy 之外打开的」，只显示 | 否，只计入整机汇总 | 普通任务同主人（只显示）；共享任务否 |
| 他人任务标题、进程、项目资源 | 是 | 否 | 普通任务同主人；共享任务否 |
| 进程命令行 | 本机界面显示可执行文件名与项目，完整命令行仅本机展开时显示 | 只显示自己进程的可执行文件名与项目 | 只显示可执行文件名 |
| 这台电脑上与 Cindy 无关的进程 | 只计入整机负载，不列明细 | 同左 | 同左 |
| 收尾规则与记录 | 是，全部 | 只看到作用于自己的规则摘要（阈值、提醒时长、能否保留）与自己的记录 | 同所在身份 |
| 供应商分享受邀者 | 主人可见其 Agent 进程负载 | 不适用（受邀者的任务不在这台电脑上运行，不提供运行情况入口） | — |

命令行可能包含令牌、路径等敏感信息，远程投影一律不带完整命令行；推送与提醒卡只写资源名称与项目，遵守[日志脱敏](../dev-rules/log-upload-and-redaction.md)的方向。

### 8.2 谁能结束什么

所有结束操作只限 Cindy 开出来的进程（第 1.6 节），以下各角色的范围都在这个前提之内：

- 机器主人：任何 Cindy 开出来的进程与项目资源实例，不论归属谁。Cindy 之外的实例（包括项目报告的）和其他进程都不能经 Cindy 结束，不提供二次确认的例外。
- 共享任务访客：能管理**自己的回合让 Cindy 开出来的**进程与项目资源（决策 1）——结束、对收尾提醒「保留 1 小时」（若主人允许）或「现在关闭」；
  不能结束房主或其他访客的，不能改规则。被移出共享任务或共享结束后，访客立即失去这些操作；他已启动的进程归属不变，
  按「任务结束后清理残留进程」处理。
- Agent：只能结束 / 释放自己任务启动的；共享任务里只有访客范围（第 4.1 节）。
- 每次结束都在被控端按认证身份重新认领（第 6.1 节）并判定归属与权限（与现有 `process-monitor:terminate-agent` 一样执行前重扫），
  不信任请求里携带的归属或令牌字段；认领失败一律拒绝。

### 8.3 协议与准入

- 新增两个 device-link invoke：`maker:machine:usage`（只读，后台链路，带租约）与 `maker:machine:release`（写）。
  协议定义放在 `packages/device-link/src/machineUsage.ts`，登记 allowlist，按[跨端协议兼容](../dev-rules/protocol-compatibility.md)写协议记录，
  并同步自建中转（只转发，不需要理解内容）。
- 同账号路径：两个 channel 登记 `packages/device-link/src/allowlist.ts`，沿用现有远程控制准入，返回主人范围。
- 访客路径：访客的请求不走同账号 allowlist，而是加进共享任务 dispatch 自己的默认拒绝门（`apps/desktop/src/main/device-link/sharedTaskDispatch.ts`
  里与同账号白名单刻意分开的集合）。请求必须带共享任务 ID，被控端复核成员资格后按访客身份裁剪：`usage` 只返回整机汇总与该访客的切片；
  `release` 只接受 Cindy 开出来且归属于该访客的对象，认领与归属在被控端重新判定。同账号路径的 `release` 同样只接受 Cindy 开出来的对象。`maker:machine:status` 与 `list_machines` 对访客仍然拒绝，
  访客的入口只有 `usage`。
- 旧版被控端返回 `CHANNEL_NOT_ALLOWED` 时，界面显示「这台电脑的 Cindy 需要更新后才能查看运行情况」，不重试。

### 8.4 需要同步改写的现有规则

放宽访客权限（决策 1）与默认开启收尾（决策 2）需要在实现同一个 PR 里改写以下规则文档，并按各自的门禁过审：

| 文档 | 现有条款 | 改写为 |
| --- | --- | --- |
| [共享任务](../product-rules/shared-task-mode.md)「权限与顺序」 | 「房主保留……后台/定时任务管理权限」；带 `hostOwnedConfirmation` 的宿主确认只由房主处理 | 增加：访客可查看这台电脑的运行情况（整机汇总 + 自己的明细），可结束自己的回合让 Cindy 开出来的进程与项目资源，可处理针对自己资源的收尾提醒卡（保留 / 现在关闭）；收尾提醒卡是归属人可操作的宿主卡，不属于 `hostOwnedConfirmation`。房主仍独占规则设置、他人进程管理与后台 / 定时任务管理 |
| [共享任务](../product-rules/shared-task-mode.md)「验收」 | 访客绕过界面调用房主专属 channel 均被拒 | 增加：访客调用 `usage` 拿不到他人明细；`release` 他人对象被拒；被移出后立即被拒 |
| [Cindy 的机器](../product-rules/cindy-machines.md) §3、§4 | `list_machines` 与 `maker:machine:status` 在共享任务里拒绝；协议「不进共享任务访客白名单」 | 保留这两条，另记：`maker:machine:usage` 是给访客的裁剪视图，只能查询任务所在的这台电脑，走共享任务 dispatch，不经同账号白名单 |
| [跨端协议兼容](../dev-rules/protocol-compatibility.md) 下新增协议记录 | — | `maker:machine:usage` / `maker:machine:release` 的字段、裁剪规则、访客准入、`release` 只接受 Cindy 开出来的对象，以及旧版回退；同步自建中转 |
| [普通任务闲置释放](../claude-idle-release.md) | 只描述 Agent 运行时的释放 | 增加一段指向本设计：残留进程与项目资源的收尾由新规则负责，二者共用「任务真正空闲」判据 |

## 9. 现有能力复用与需新增的模块

### 9.1 复用

整机状态（`localStatusCore`）、进程扫描与子树聚合（`agent-scan`、`sampler`）、安全杀树、Agent 进程登记表、终端作业的任务 scope 绑定、
闲置释放的空闲判据、按需租用（`quota-overview` 的 `acquire` / `lease`）、项目文件的哈希确认流程、脚本执行器的环境过滤与超时、
来源盖章（`sourceDevice`、`sharedTaskAuthor`）、使用者身份（`controlledBy`、共享任务成员、分享 `activeControllers`）、通知操作。

### 9.2 新增

| 模块 | 建议位置 | 职责 |
| --- | --- | --- |
| 进程台账 | `apps/desktop/src/main/machine-usage/ledger.ts`（core 与 Host 共用） | 汇总各启动点的登记、每任务令牌的签发与注销、按第 6.1 节认领（进程树核对、读进程环境核对令牌与时间窗）、退出注销、崩溃恢复小文件 |
| 使用者目录 | `machine-usage/users.ts` | 把同账号控制端、共享任务成员、分享受邀者、本机主人合成统一的「使用者」，提供任务 → 使用者映射 |
| 用量快照 | `machine-usage/snapshot.ts` | 租约管理、单采样器、按使用者 / 任务聚合，按调用者身份裁剪 |
| 规则引擎 | `machine-usage/policy.ts` + 设置存储 | 事件订阅、截止时间计算、单计时器调度、复核、提醒与保留、执行关闭、收尾记录 |
| 项目资源适配 | `machine-usage/projectResources.ts` | 读取与确认 `.cindy/resources.json`、执行 `list` / `release`、解析 `cindy-resources/1` |
| 资源事件入口 | `machine-usage/resourceEvents.ts` | 接收项目创建 / 状态变化通知，先按台账认领 pid，再按需运行对应 `list`；不采信通知的归属信息 |
| 协议 | `packages/device-link/src/machineUsage.ts` | `usage` / `release` 的 schema、容错解析、示例 |
| 共享视图模型 | `packages/maker-shared/src/machineUsage*.ts` | 桌面与手机同一份展示投影（排序、汇总文案、单位） |
| 启动点接入 | Agent 运行时及其 shell / `terminal_*` 工具作业、ACP（`acpHostCore`）、远程执行器 shell、Pi 子代理、调度器脚本 | 登记并注入本任务令牌 `CINDY_OWNER_TAG`；远程使用者任务按设定 nice 启动；人手动操作的内置终端页签不注入 |
| 访客准入 | `sharedTaskDispatch.ts` 的访客门 | 放行 `usage` / `release`，复核成员资格并按访客裁剪（第 8.3 节） |
| 界面 | 桌面：资源用量面板「按使用者」、设备详情「运行情况」（主人）、共享任务页「运行情况」侧栏（访客）、设置小节、任务内提醒卡；手机：设备详情「运行情况」（主人）、共享任务页「运行情况」（访客）、提醒卡 | — |
| Agent 工具 | `packages/lizi-mcps/src/xdt-helper/machine_usage.ts` | 第 4.4 节 |

## 10. 分阶段落地

每阶段可独立验收，均须通过第 3.5 节的负担验证。

**阶段 1：按需查看（只读）**
- 内容：`maker:machine:usage` 只读通道（先只对机器主人开放）；本机资源用量面板增加按来源设备 / 任务分组；桌面设备详情与手机设备详情的「运行情况」区块
  （整机三项 + 按任务汇总，用现有 Agent 根进程树）。
- 验收：在另一台电脑和手机上打开共享电脑详情，能看到整机负载和每个任务占用；关闭页面 15 秒内被控端停止采样；静止 1 小时零扫描。

**阶段 2：项目声明与闲置收尾（替换 `reap-hourly.sh`）**
- 内容：最小台账与任务令牌（Claude / Codex / Pi 运行时及其 shell 工具作业的启动登记、令牌注入、第 6.1 节的认领核对），
  这是只结束 Cindy 开出来的进程（决策 6）的前提，所以放在本阶段；`.cindy/resources.json` 读取、主人确认（确认页写明默认生效、
  对所有人在 Cindy 任务里开出来的实例生效、Cindy 之外打开的不会被关闭）、`list` / `release` 执行与越界检查；「运行情况」里显示项目资源与闲置时长，
  Cindy 之外的实例单列且无结束按钮；主人手动关闭 Cindy 开出来的实例；设置里的「自动收尾」（默认开）「项目资源闲置」「收尾前提醒」「允许保留」；按截止时间唤醒；
  任务内提醒卡与推送，共享任务里归属的访客可在卡上「保留 1 小时」或「现在关闭」（[共享任务](../product-rules/shared-task-mode.md)中提醒卡一条随本阶段改写）；
  收尾记录。xdt 仓库同步提供 `--cindy`、`--only` 与资源创建 / 状态变化通知。
- 验收：主人确认 xdt 的声明、不碰任何设置，删除 `reap-hourly.sh` 后，**Cindy 开出来的编辑器和玩法服，收尾效果与 `reap-hourly.sh` 一致**
  （含主人自己在 Cindy 任务里打开的，以及 `setsid` 脱离进程树的 watcher）；主人在终端里手动打开的编辑器只显示、闲置超时也不被关闭、没有结束按钮，
  也不触发提醒推送和项目命令；外部进程手动设置任意 `CINDY_OWNER_TAG`、或带已结束任务的旧令牌，都不被认领；项目 `release` 关掉了 Cindy 之外的实例时
  记为越界并暂停该声明的自动收尾；
  访客在共享任务里提前 5 分钟收到提醒，连续保留多次每次延后 1 小时；主人关闭保留后卡片无保留按钮；主人关闭自动收尾后不再关闭且零计时器；
  上游 `LizUGC/Tools` 新增模块不影响收尾；长任务中途创建的预览窗口能从创建事件被发现；从未创建预览窗口时零项目命令调用；
  `release` 返回 `4` 或超时时不发送结束信号，`4` 经 5 分钟复核再试；0 分钟规则在 `idle` 变化事件后复核，无周期查询。

**阶段 3：访客查看运行情况与管理自己的进程**
- 内容：共享任务页「运行情况」入口（桌面、手机）；`sharedTaskDispatch.ts` 访客门放行 `usage` / `release` 并按访客裁剪；访客结束自己的进程与项目资源；
  第 8.4 节的规则文档改写与协议记录。
- 验收：访客只看到整机汇总和自己的明细，看不到其他人的名字和负载拆分，也看不到 Cindy 之外的实例；访客结束自己回合打开的 XDT2 预览窗口成功，绕过界面请求房主或其他访客的对象被被控端拒绝；
  被移出共享任务后立即被拒；访客关闭侧栏 15 秒内被控端停止采样；`maker:machine:status` 与 `list_machines` 对访客仍拒绝。

**阶段 4：进程台账、残留进程清理、优先级与并发**
- 内容：台账接入其余启动点（ACP、远程执行器 shell、Pi 子代理、调度器脚本）；「任务结束后清理残留进程」（默认只针对访客任务）与「也清理我自己任务的残留进程」；「人离开后收尾」；
  远程任务启动时设 nice；同时运行上限（总数 / 每人）；主人手动结束任一使用者的进程或全部进程并通知对方；访客明细扩展到全部归属进程；Pi / ACP 进程树纳入退出清理。
- 验收：访客触发的回合启动的 `npm run dev` 和带令牌、`setsid` 脱离的 watcher 在任务空闲 5 分钟后被关闭，主人自己任务的残留进程默认不动、打开开关后才清理；
  同一时刻主人在终端手动启动的同名进程不受影响，主人与访客都看不到它的结束按钮；
  运行中的回合与后台作业不受影响；访客任务及其子进程 nice 为 10 且无周期扫描；超出上限时新回合排队并说明原因。

**阶段 5：Node Host 与 Agent**
- 内容：Node Host 接入台账、快照、项目资源与规则引擎（项目声明由同账号 Desktop 远程确认）；`machine_usage` Agent 工具；手机端的主人远程设置。
- 验收：Host 机器上阶段 1–4 的验收全部通过；Agent 在普通任务里能查看并释放自己任务的资源，在共享任务里只拿到访客范围。

## 11. 决策记录

第一版草稿列出的 5 个产品方向问题已于 2026-11-29 由用户裁决；2026-11-30 用户又确认了「只结束 Cindy 开出来的进程」的安全原则（决策 6，第 1.6 节），
并据此收窄了决策 4：项目规则对主人照样生效，但只管主人在 Cindy 任务里开的，Cindy 之外手动开的不管；原先「归不到任何任务的实例走本机通知」
改为只显示 / 在面板提示。结论与影响章节见第 1.5 节，目前没有待决的产品方向问题。

以下是本设计自行做出的技术取舍，评审时如有异议请指出：

- 项目声明的信任范围：确认的是声明文件，不锁定被调用脚本的内容（第 7.4 节）。
- 项目命令只在主人登记的主 checkout 执行，不在任务 worktree 执行（第 7.4 节）。
- 脱离进程树的进程靠每任务 128 位随机令牌认领，令牌由 Cindy 自己从进程环境读取，并与令牌表、启动记录、启动时间窗、系统用户一并核对；
  读不到就不认领。同一系统用户复制令牌不在防护模型内（第 6.1 节）。
- 项目报告的实例必须全部 pid 都认领成功才算 Cindy 开出来的；不采信项目报告的归属信息，`cwd` 只用于分组（第 6.1、7.3 节）。
- 人手动操作的内置终端页签不注入令牌，在里面手动开的程序按 Cindy 之外处理（第 6.1 节）。
- 不为主人保留「二次确认后结束 Cindy 之外实例」的例外（理由见第 1.6 节）。
- `release` 只能关闭指定实例，并做前后越界检查；越界即暂停该声明的自动收尾（第 6.4、7.3 节）。
- 优先级在启动时设定、由子进程继承，不新增周期扫描（第 3.4 节）。
