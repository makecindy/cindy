# 客户端日志上报与脱敏（红线）

> **读取时机**：修改客户端日志采集、脱敏、上报、崩溃补传或手机诊断卡之前
> **适用路径**：`apps/desktop/src/main/log-upload/**`、`apps/desktop/src/main/{logger,lifecycle}.ts`、`apps/desktop/src/shared/{mainLogRecordFormat,logUpload,logRetention}.ts`、`apps/mobile/src/debug/{mobileDebugLog,mobileDebugRecord,mobileDebugFiles,diagnosticEvents}*`、`apps/mobile/src/session/PhoneDiagnosticCard.tsx`、`apps/desktop/src/renderer/lib/structuredDiagnostics.ts`

- **记录边界**：续行必须前置空格转义，且读侧仅信任第 0 字节为格式哨兵的文件（防止日志正文伪造放行头）。
- **白名单只收不放（deny-by-default）**：未知来源一律丢弃，`console` 永不放行；含用户内容的子 scope 拆出精准白名单，绝不整根放行。
- **脱敏只增不减且顺序敏感**：`proxy` 日志须逐标量字段白名单重建，不原样搬 `msg`/`body`。
- **授权与单区烘焙**：状态不可读按 `unknown` 保留待补传标记不清空；手动上传不读崩溃开关；日志目标仅构建期单区注入并运行期交叉校验 region。

## 结构化诊断事件

- **通道分离**：自动结构化事件走 `@cindy/maker-shared/diagnostic-events` 共享核心，经 `encodeDiagnosticBatchForSls` 以 `__topic__: 'cindy-diag-event'` 写入同一单区日志目标；崩溃补传与手动日志仍走 `cindy-client-log`，两者不得混用 topic。编码前必须满足 `target.region === region` 且上传编号前缀与 region 一致。
- **只走共享核心的白名单与脱敏**：事件只经 `sanitizeStructuredDiagnosticEvent` 入队，`meta` 只收 `STRUCTURED_DIAGNOSTIC_META_KEYS` 与以 Count/Errors/Issues/Total/Ms 结尾的数值键；渲染进程上报只接受固定类别，主进程重新清洗并限流。CSP 只记指令与 disposition，不记 blockedURI；媒体只记错误码与体积分档，不记文件名；同步与 TURN 只记分类码。不得在客户端另开放行口子。
- **开关与默认值**：正式版默认关闭，Beta、Canary 与预发布版本默认开启；用户显式设置永远优先，且始终以隐私同意为前提。手动日志上传与一次性「发送错误摘要」不读自动开关。
- **清空与保留**：关闭开关、隐私同意明确为否、退出登录或切换账号时立即清空队列与落盘文件；隐私同意、设置文件或更新渠道与 Canary 标记不可读按 `unknown` 处理，保留队列与待补传标记，不新增记录也不上传。登录态未就绪时账号范围按 `auth-pending` 处理，不得删除上一轮事件；账号范围只用不可逆摘要，禁止直传原始账号 ID。
- **重试**：崩溃补传断网时按 15s/60s/300s 退避，联网或唤醒立即重试，防重入并在退出时清理计时器；断网与上传限流只等待、不消耗重试次数，退出后不再排新重试。结构化事件尊重 413 与 `Retry-After`，失败不丢队列。
- **渲染进程触发的上传**：记录、崩溃回执、状态快照、一次性摘要与联网通知共用主进程限流，强制上传各有冷却；崩溃回执只引用确实包含该事件的批次编号，否则显示待发送。

### 排查手机端等待和卡顿

手机本地记录和自动结构化事件的采样周期、阈值与限频不同。先在手机诊断日志中查 `automatic diagnostics status` 的配置、开关、联网状态、待发条数和距上次成功的时间。这个状态只写本地，无法证明某一条已送达。再按事件时间、平台、事件写入时的 `buildVersion` 和错误码核对云端记录。上传批次的版本可能来自升级后的客户端，同一原生构建也可能加载不同的热更新。

| 事件 | 记录条件 |
| --- | --- |
| `JS_STALL_SEVERE` | 前台每秒检查一次，超期至少 5 秒，过滤疑似挂起和时钟偏差 |
| `JS_STALL_BURST` | 同一段前台活动中，60 秒内 3 次超期至少 1 秒且低于严重阈值，间隔至少 2 分钟再报 |
| `MOBILE_HEAP_HIGH` | 前台每 30 秒最多采一次，连续两次 JS 已分配量达到 1 GiB 或单次达到 1.5 GiB，间隔至少 5 分钟再报。消息缓存为估算量，不能据此断言泄漏 |
| `MOBILE_RECOVERY_SLOW` | 页面获得焦点且在前台的累计同步等待达到 10 秒，仍在等待时也记录 |
| `MOBILE_LINK_TIMEOUT` | 请求超时且等待至少 10 秒或设备已被判定为无响应，剔除跨前后台、网络状态切换和已撤权请求 |
| `MOBILE_VIDEO_START_SLOW` | 前台可见的本地转发视频请求自动播放 10 秒后仍在起点加载，首帧和开始播放分开计量 |

新增事件沿用原有开关、同意状态、账号隔离、脱敏及重试机制。同一错误码每分钟最多记录一次。事件只带受控码、固定说明和数值或状态摘要，排查时不补传聊天正文、设备名、文件名和媒体地址。

## 手机诊断日志

- 日志后台只接收白名单投影，上传不得读取详细 Debug 文件。发送给电脑任务属于用户主动导出，不是日志后台的另一条通道。
- `request_phone_diagnostic_logs` 只在本机当前任务请求：目标限声明 `phone-diagnostics-v1`、发来当前消息且正在查看该任务的同账号手机；共享任务访客、受限控制端、远程任务与插件不支持。工具立即返回，不等待上传；只有用户每次在手机卡片上点「上传」才发送，拒绝、掉线或旧版本不发送。
- 只打包用户所选时间段内 `cindy-debug/` 中已落盘且经 `mobileDebugRecord.ts` 脱敏的完整记录，不读其他文件。压缩包作为普通附件发回该任务，优先直连，否则用普通附件云中转，不进日志后台；到达后供该任务的 Agent 和模型读取。缓存压缩包发送结束即删，冷启动清理残留。改变触发条件、接收方、读取范围或传输路线须经维护者确认。
