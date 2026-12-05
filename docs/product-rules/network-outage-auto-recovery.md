# 断网与重启后的无人值守自动恢复

> **读取时机**：修改断网重试、离线等待、本地代理不可达恢复、目标模式断网处理，或重启后中断任务自动继续之前
> **适用路径**：`apps/desktop/src/main/maker-ipc/**/{networkRecovery*,startupInterruptedAutoResume,startupAutoContinuePending,interruptedTurnAutoResume*}*`、
> `apps/desktop/src/main/localDb/sessionInterruptionBoot*`、
> `apps/desktop/src/main/goal-host/**/{controller,usageLimit,index}*`、
> `apps/desktop/src/renderer/components/log-support/StartupRecoveryDialogs*`、
> `apps/desktop/src/renderer/components/chat/ErrorBanner*`、
> `apps/mobile/src/session/{inputProjection,InlineQueueSection,autoResumePresentation}*`

2026-12-04 裁决。网络中断、本地代理失效、远端执行电脑离线或应用重启后，正在推进的无人值守任务不该全部报错停死并要求用户逐条手动点重试。

## 行为

- **瞬断快速退避不因运行时自闭被误杀**：Agent 收到终态错误后在 250ms drain 宽限到期调用 `closeFromRuntime()` 自闭运行时，只要这次关闭来自运行时自闭（`closeReason === 'unexpected' && session.wasClosedByRuntime()`），就保留进行中的中断自愈、供应商组换机 hold、用量等待与断网等待，不再把刚排起的自动续跑撕掉；用户显式关闭、Stop 或删除仍照常撤销。
- **持久化断网恢复等待（跨短退避耗尽、发送前失败与重启）**：
  - 当短退避（3s–20s）耗尽、模型组/供应商组全候选因断网失败，或发送前预检因断网／本地代理不可达（`ECONNREFUSED`）／远端执行电脑离线（`REMOTE_AGENT_DEVICE_UNREACHABLE`）／离线态 `MODEL_SELECTION_UNAVAILABLE` 失败时，普通任务、伙伴任务与定时任务自动挂入持久化「等待网络恢复」（保存到账号作用域下的 `network-recovery-waits.json`，与 `usage-limit-waits.json` 同款原子文件存储）。
  - 错误横幅照常展示原始错误与手动「重试」按钮，同时显示「网络恢复后自动继续 · 取消」（远端执行电脑离线显示「设备重新连上后自动继续 · 取消」）；用户随时可点重试、取消、换模型或发新消息接手。
  - **目标模式**：断网／代理不可达或派发前网络异常不再把活跃目标直接打成 `blocked`，而是复用 `usageLimited` 持久化态（`lastReason: 'network unavailable'`、不消耗 `turnsUsed`），并把首次失败时刻与在线重试次数落到 `session_goals`（`network_first_failed_at` / `network_online_attempts`，0172 迁移），在重启与连通恢复后自动继续，并写入「网络已恢复，继续推进目标」提示。
- **启动期无人值守自动继续**：
  - 应用重启或崩溃恢复后，主进程在加载持久化等待、调度器与目标模式后，默认自动恢复上次运行中被中断的任务（`activeTurnStartedAt > lastTurnEndedAt`）：
    - 若当前已连通：按 1.5s 步长（最大 30s 窗口）错峰自动继续，不再用阻塞弹窗卡住无人值守流程。顶部只弹一次 5 秒的轻量提示（如「已自动继续 N 个上次中断的任务」），不做常驻进度条；每个任务的进度看左侧任务栏。
    - **恢复中的任务不显示红色出错**（2026-12-05 用户要求）：在线错峰批次里的任务在左侧任务栏显示静止的虚线圈「等待自动继续」，派发后由模型受理即转为运行中的转圈；只有自动继续失败、被其他续跑取代，或派发后 2 分钟仍未被受理，才恢复红色出错与红点。
      - 决定前，只有本轮候选扫描覆盖的普通任务中断才先按「等待自动继续」展示，避免启动瞬间闪红。批次外的中断在决定时恢复红色；60 秒还未决定时先恢复红色，稍后确实要续跑的任务在派发前复核通过后切回等待，不影响自动续跑本身。
      - 只改展示，不提前写入中断确认（`lastTurnEndedAt` 仍在模型受理后才写），崩溃后仍能再次识别中断。
      - 手机与远程控制端拿到的会话数据同样不带这条中断证据，所以也不显示红色；它们暂不显示「等待自动继续」的虚线圈。
      - 边界：启动时仍断网而挂入断网恢复等待的任务、运行中的断网等待与用量上限等待，保持原来的红色出错加横幅提示。Node Host 与 host client 模式不登记，展示保持原样。
    - 若启动时仍断网：自动挂入持久化断网恢复等待，并轻量提示「发现 N 个上次中断的任务，将在网络恢复后自动继续」。
  - 正常退出前也会将尚在短退避或供应商组重连窗口内的可恢复任务快照落盘到 `network-recovery-waits.json`，重启后自动接续。
  - 若用户显式关闭 `interruptedTurnAutoResume` 总开关，则跳过启动自动继续并回退保留原有弹窗与单会话横幅。

- **仅续跑的轮次不重放**：已受理且按原错误原因只能续跑的轮次，切换到断网等待或重启后仍只发隐藏续跑指令；不能因没有落库的助手输出而重发原指令。

## 故障半径与边界（反风暴与严格止损）

- **平时零后台流量**：无等待任务时不启动任何探针或定时器。
- **单发共享连通性探针 + 事件立即唤醒**：无论多少任务在等待，整个进程共用同一条轻量 `HEAD` 探针（经 `outboundFetch`，覆盖本机代理重启场景；代理挂掉时本地毫秒级 `ECONNREFUSED`，零外部流量），指数退避 `15s → 30s → 1m → 2m → 5m` 封顶；同时监听网卡/系统代理变更、`powerMonitor.on('resume')`、Device Link 重连、远端设备上线与任意上游产出事件，恢复时立即触发验证并按 1.5s 错峰唤醒。
  普通任务与目标模式共用同一份探活结果：失败结果复用到下一次退避窗口，成功结果供同批错峰续跑复用。网络变化、系统唤醒与 Device Link 重连清除旧结果。
  分享供应商的等待保留原分享位置；上线匹配、定时检查与派发前复核均使用当前授权分享所对应的设备连接。目录未就绪或分享已不可用时不按本机联网状态误唤醒，也不为等待额外拉取目录。
- **严格白名单**：绝不接管账号用量上限（交给 [用量上限自动继续](usage-limit-auto-continue.md)）、鉴权/4xx/余额不足、安全拒绝、OAuth 账号池为空、工具死循环、输出超限，或用户显式停止/取消/清空/换模型/共享访客回合。
- **双重硬止损**：
  1. **最长等待 24 小时**：跨重启保留首次失败时刻（`firstFailedAt`），超过 24 小时自动取消等待并保留错误横幅与手动重试，避免数天后拉起过时任务。
  2. **在线确认后最多连续重试 3 次**：本机离线／代理不可达不消耗在线重试次数；连通确认可用后若连续 3 次重试仍无实质产出，即停下并交回人工处理（有实质产出即归零）。
