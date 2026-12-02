# 自动化检查恢复投影

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

运行状态和已读回执保留历史事实。当前警告只保留未被**同一自动化**更新成功运行恢复的失败；
另一自动化成功不能清除它。任务列表红点与任务内警告共用此恢复判定；已恢复的失败即使
历史记录仍未读，也不再贡献任务列表红点或完成未读点。新的失败与真实任务终止错误仍须
正常标红。检查受阻与实际执行失败分别显示；原有运行历史页面及其已读状态保持不变。
轻量侧栏协议新增可选 `failureKind` / `failureRecovered`，旧端忽略，新端缺省按普通失败处理。

任务页与桌面收件箱环境健康条另按对话进展决定是否展示绑定会话上的非持久执行失败提示。轻量索引在失败行携带可选的
`finishedAt`（Unix 毫秒）与 `preRunTransientQuiet: true`（仅当该次前置检查失败处于 24 小时静默窗口内时）。
当绑定会话在失败结束后又启动并正常收尾了新一轮（`activeTurnStartedAt > finishedAt && lastTurnEndedAt >= activeTurnStartedAt`
且无未处置错误尾行）时，桌面与手机统一收起该条非持久执行失败提示（涵盖直接执行失败与 `scheduled task auto-resume failed`；
后者在缺少 turn 时间戳的旧宿主上仍兼容 `userSendAt > finishedAt`），但前置检查失败与持久阻塞
（`TASK_ACTION_AUTHORIZATION_EXPIRED`、一次性重建提示、派发前路由不可用、绑定插件引擎拒绝、登录／订阅池受限以及 `MODEL_CATALOG_UNCONFIRMED`／`MODEL_SELECTION_UNAVAILABLE` 等）
永不被会话活动取代。调度执行期遇到上游模型过载时，主进程与 Host 统一落库与语言无关的 `[UPSTREAM_OVERLOADED] <detail>`，
不再把 IM 渠道的本地化过载文案写进运行记录；消费端同时兼容旧宿主已落库的 12 语言本地化过载前缀与原始英文过载文案
（`at capacity` / `currently overloaded` / `overloaded_error` / HTTP 529）。收件箱环境健康条据此排除上游模型过载、
24 小时静默期内的瞬时前置检查故障（`preRunTransientQuiet: true`）以及已被干净轮次取代的绑定执行失败，待 24 小时升级
（不再带 `preRunTransientQuiet`）或遇到真实持久阻塞时正常展示；旧宿主缺少新增可选字段时继续按原逻辑降级，旧控制端忽略未知字段。
列表红点、运行结果和已读回执继续沿用上述调度规则（实现见 `packages/maker-shared/src/scheduleModel.ts`、
`apps/desktop/src/main/scheduler-host/runner.ts`、`apps/desktop/src/main/scheduler-host/storage.ts`
与 `apps/desktop/src/renderer/features/cc-agent/sidebar/environmentHealth.ts`）。

多条自动化共用任务时，为自动化列表补充的未恢复失败行不携带 `sessionId`，避免改变任务归属；
原绑定任务通过可选 `failureOriginSessionId` 保留，桌面环境健康条用它判断后续干净进展是否已取代
非持久失败。旧端忽略该字段，字段缺失时沿用原有判断；它不改变任务归属或恢复条件。

会话收尾落库后，已有的 `local-db:sessions:patched` 在同一条通知中携带生效的开始与结束时间。
在静默续跑前加载的侧栏快照直接应用该增量并重新判断提示，无需重拉会话或自动化列表。

前置检查仍遵守 exit 0 放行、exit 2 跳过、其他值阻止执行。脚本可在 stdout 单独输出一行
`CINDY_PRECHECK_OK`，表示检查完整完成（包括正常无事可做的跳过）。只有 exit 0/2 且输出未
截断时记录可选 `checkSucceeded: true`；错误、超时、取消和退避跳过不构成恢复。
该标记只恢复此前的检查故障，不恢复 Agent 执行失败；旧脚本不输出、旧客户端不识别均不影响
原有退出码语义。实现见 `scheduler-host/pre-run-hook.ts` 与 `scheduler-host/storage.ts`。
macOS/Linux 上命令先经 `sh -n` 语法预检：shell 语法错误的退出码同为 2，不预检会被误记为
跳过而让任务悄悄停摆。保存时直接拒绝（INVALID_PARAMS），已保存的旧命令在运行时按失败记录并提醒。

PR 检查受阻时可以在 stdout 单独输出 `CINDY_PR_CHECK_DIAGNOSIS ` 后接一行 JSON。
`kind` 取 `dns`、`timeout`、`auth`、`rate-limit` 或 `unknown`，DNS 诊断附带
`host`。脚本提供连续失败次数 `failures` 和退避结束时间 `retryAt`（Unix 毫秒）。
执行端仅在脚本失败且 stdout 完整时读取，为有效数据补上本机名称，然后将
`prCheckDiagnosis` 随运行记录和轻量索引传递。缺失或无效的诊断沿用原有提示，
退出码、恢复条件与调度频率沿用原有约定。stderr 首行仍供旧版执行端提取摘要。

可自动重试的瞬时前置检查故障（`prCheckDiagnosis.kind` 为 `rate-limit` / `timeout` / `dns`，
或无结构化诊断且无插件缺失时 stderr 命中共享 `TRANSIENT_PRECHECK_STDERR_TOKENS`，含限流、
`unexpected end of JSON input` / `unexpected EOF`、常见连接/DNS/超时与网关 502/503/504 抖动；
明确的 shell 语法诊断不计为瞬时故障）
在首次发生后的 24 小时内静默处理：
`preRunHookResult` 记录可选 `transientQuiet: true`，运行仍落 `status: 'failed'` 但生而已读
（`readAt = finishedAt`），不推进绑定任务的活动时间／`updatedAt`、不发外发通知、
不将已归档目标留在活跃列表，并广播带可选 `silenced: true` 的 `failed` 事件；轻量索引同步透传可选
`preRunTransientQuiet: true`，使桌面收件箱环境健康条在 24 小时静默期内也不误弹顶栏横幅。
任务内失败横幅不依赖已读回执，因此打开任务仍可看到未恢复的提示，并在后续 `CINDY_PRECHECK_OK`
或成功运行后自动消失；旧控制端忽略未知字段，凭 `readAt` 同样不亮未读红点、不拉入收件箱「待处理」。
同一自动化若连续超过 24 小时仍未恢复（或距上次升级提醒又满 24 小时），下一次瞬时失败会升级为
正常未读失败并补发兜底提醒；`hasUnrecoveredMatchingFailure` 既排除 `transientQuiet` 记录、
也将瞬时前置检查失败的去重窗口限定在 24 小时内，避免首次静默记录或上一次升级记录吞掉到期后的
兜底外发通知。prompt 与 script 两种执行模式均遵守 `quietFailure` 静默判定。`auth`、
`missingPlugin`、`unknown` 与执行期失败仍立即提醒。
