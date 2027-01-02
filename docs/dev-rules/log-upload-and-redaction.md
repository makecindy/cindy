# 客户端日志上报与脱敏（红线）

> **读取时机**：修改客户端日志采集、脱敏、上报、崩溃补传或手机诊断卡之前
> **适用路径**：`apps/desktop/src/main/log-upload/**`、`apps/desktop/src/main/{logger,lifecycle}.ts`、`apps/desktop/src/shared/{mainLogRecordFormat,logUpload,logRetention}.ts`、`apps/mobile/src/debug/{mobileDebugLog,mobileDebugRecord,mobileDebugFiles,diagnosticEvents}*`、`apps/mobile/src/session/PhoneDiagnosticCard.tsx`、`apps/desktop/src/renderer/lib/structuredDiagnostics.ts`

- **记录边界**：续行必须前置空格转义，且读侧仅信任第 0 字节为格式哨兵的文件（防止日志正文伪造放行头）。
- **白名单只收不放（deny-by-default）**：未知来源一律丢弃，`console` 永不放行；含用户内容的子 scope 拆出精准白名单，绝不整根放行。
- **脱敏只增不减且顺序敏感**：`proxy` 日志须逐标量字段白名单重建，不原样搬 `msg`/`body`。
- **授权与单区烘焙**：状态不可读按 `unknown` 保留待补传标记不清空；手动上传不读崩溃开关；日志目标仅构建期单区注入并运行期交叉校验 region。

## 结构化诊断事件

- **通道分离**：自动结构化事件走 `@cindy/maker-shared/diagnostic-events` 共享核心，经 `encodeDiagnosticBatchForSls` 以 `__topic__: 'cindy-diag-event'` 写入同一单区日志目标；崩溃补传与手动日志仍走 `cindy-client-log`，两者不得混用 topic。编码前必须满足 `target.region === region` 且上传编号前缀与 region 一致。
- **只走共享核心的白名单与脱敏**：事件只经 `sanitizeStructuredDiagnosticEvent` 入队，`meta` 只收 `STRUCTURED_DIAGNOSTIC_META_KEYS` 与以 Count/Errors/Issues/Total/Ms 结尾的数值键；渲染进程上报只接受固定类别，主进程重新清洗并限流。CSP 只记指令、disposition 与固定清单的被拦来源分类（`reason`），不记 blockedURI 原文，其中 `attachment_transfer` 指应用自己的附件中转地址；媒体只记错误码与体积分档，不记文件名；桌面端附件上传失败另记固定清单内的 `reason`（清单外记 `OTHER`），能证明是发送方取消或同批首个失败连带取消的，分别记 `CANCELLED_BY_SENDER`、`CANCELLED_BY_SIBLING_FAILURE`；对端不可用（`UPLOAD_PEER_UNAVAILABLE`）按 `agentNetMediaFailure.ts` 的清单区分，`PEER_*` 是自己的设备，`SHARE_*` 是共享任务或供应商分享的对端；同步与 TURN 只记分类码。不得在客户端另开放行口子。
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
| `MOBILE_HEAP_HIGH` | 前台每 30 秒最多采一次，连续两次 JS 已分配量达到 1 GiB 或单次达到 1.5 GiB，间隔至少 5 分钟再报。消息缓存为估算量，不能据此断言泄漏。计数都在释放缓存前取 |
| `MOBILE_HEAP_GROWTH` | 同一段前台活动中，每 5 分钟取一次 JS 已分配量的最低值，比此前的最低值高出至少 400 MiB 且自身达到 700 MiB 时记录，每次 App 运行最多一条。`heapMiBTotal` 是这个最低值，不是当时的读数。`openedTaskCount` 是本段前台新打开的不同任务数。两个阈值没有线上分布数据，先按保守值设定 |
| `MOBILE_RECOVERY_SLOW` | 页面获得焦点且在前台的累计同步等待达到 10 秒，仍在等待时也记录。`action` 是达到 10 秒时所在的阶段：`connect` 等连接（含电脑离线）、`subscribe` 等订阅确认、`content` 等首屏内容、`settle` 内容已就绪但已读确认等收尾未完成。`connectMs`、`subscribeMs`、`contentMs` 是前三个阶段各自的用时。仅 `action=subscribe` 时另带 `phase` 和 `retryCount`，含义见下文「订阅确认在等什么」 |
| `MOBILE_LINK_TIMEOUT` | 请求超时且等待至少 10 秒或设备已被判定为无响应，剔除跨前后台、网络状态切换和已撤权请求 |
| `MOBILE_HISTORY_FALLBACK` | 页面正在用的历史窗口已有内容，因电脑端拒绝历史读取而改读原始消息。已显示的内容会保留到原始消息写入，这条记录不代表用户看到了空白，是否变空看 `MOBILE_HISTORY_CLEARED`。`action` 为 `scan-budget`（单个任务超出读取预算）、`split-context`（旧版电脑端无法切分工具上下文）、`unsupported_capability`（其他不支持的情况）、`channel_not_allowed` 或 `not_registered`，`previousItemCount` 是改读前的条数 |
| `MOBILE_HISTORY_CLEARED` | 同一任务在前台可见时，消息列表由有内容变空并持续 3 秒。用户清空、回退、删除、归档，以及换任务、换账号、关闭页面和切后台都不记录。被设置等其他页面盖住期间变空的，回到任务页后仍空满 3 秒才记录。`action` 是 3 秒后的列表状态：`loading` 仍在读取、`failed` 读取出错、`unavailable` 电脑端没有历史接口、`stale` 只有过期快照、`empty` 最新结果为空 |
| `MOBILE_VOICE_CALL_DROPPED` | 语音通话在接通前或通话中因错误结束。用户挂断、切后台、缺少麦克风权限和已暂停的通话不记录。`action` 是错误码，`phase` 是中断时的阶段，正在重连时为 `reconnecting`，`durationMs` 从发起通话算起。仅 `action=microphone` 时另带 `stage`、`reason`、`source` 和 `capturedAudioMs`，含义见下文「通话为什么以麦克风错误结束」 |
| `MOBILE_VOICE_INPUT_FAILED` | 语音输入启动失败、采集中断或识别失败。缺少权限和取消不记录。`action` 是受控原因，`phase` 为 `microphone`、`asr` 或 `recognition`。听写中断按取消收尾。`engine` 为实际尝试的云端引擎（`volcengine`、`qwen`、`whisper` 或 `unknown`），`retryCount` 为本轮已发起的识别恢复次数（含空稿重试和混合通道自主恢复），`capturedAudioMs` 为采集或回放的音频时长 |
| `MOBILE_VOICE_RESULT_LOST` | 已录到声音却没有文字写入，字段与上一条相同，`empty_transcript` 表示识别正常结束但没有文字。同一次语音输入失败只记这两条中的一条 |
| `MOBILE_VIDEO_START_SLOW` | 可见的本地转发视频请求自动播放、累计前台时长达到 10 秒时仍在起点加载就记一次（也可能恰在切到后台的那一刻记录），首帧和开始播放分开计量。`durationMs` 是达到 10 秒时累计的前台时长，可超过门限，不是实际起播耗时。`action` 只记上报那一刻能直接读到的事实，不推断是否调用过播放：`frame`/`no_frame` 表示当前播放器在可见期间是否收到过首帧回调。隐藏期间到达的回调不计，所以 `no_frame` 不能证明原生层从未出帧；重新显示或重播不清零，所以 `frame` 不能证明本轮已出帧。`phase` 只描述本次观察期间看到的、已交给手机本地播放地址的连续数据范围。「交出」指原生层已接受这段数据的回包，不保证已写入连接，也不保证播放器已读到；不区分数据来自电脑还是手机缓存，也不据此判断慢在链路还是播放器。取值：`none` 还没交出任何数据、`opening` 只交出了开头预取的那一段、`beyond` 交出的连续范围已超过开头、`complete` 已交出全部数据、`gap` 观察到不连续的范围后停止观察、`ended` 起播判断已满足并停止观察（后两种在停止之后的交出情况不再观察）；`unknown` 本次观察之前这条流已有数据交出、同一条流先后或同时有多个观察（例如隐藏再显示、播放器重建、两个播放器共用一条流），无法确定本次观察完整；`unwatched` 这条流不上报交出进度（安卓或未走分段快读的流），或这条流已关闭。`phase` 为 `unknown` 或 `unwatched` 时，不单凭 `action` 下结论 |

卡顿事件的 `durationMs` 是心跳超期时长。`JS_STALL_SEVERE` 取当次，`JS_STALL_BURST` 的所有耗时都取三次中超期最久的那次。前台时长和资源快照取上报时刻，连续卡顿时可能晚于最慢区间。

- 两类卡顿都保留 `heapMiBTotal`（JS 已分配量）。字段预算有限，带阶段计时的事件省略堆容量、堆外内存、回收次数、历史窗口使用页数、网页视图数、任务数据的订阅数（`storeSubscriberCount`）和连续卡顿次数（`stallCount`，固定为 3）。旧事件的 `gcCount` 是 Hermes 启动以来的累计值。
- `longTaskMs` 是心跳超期那段时间里，被 React Native 长任务覆盖的时长，不会超过 `durationMs`。长任务指连续至少 50 毫秒没有检查是否该让出线程的任务。
    - 接近 `durationMs`：这段时间几乎都有长任务占着 JS 线程，任务里等待原生调用的时间也算在内。
    - 接近 0：已结束并记录下来的长任务只覆盖了很少的超期时间。优先查心跳送达晚了（Android 的定时器依赖界面线程）、进程被短暂挂起或短任务连续占用，但不能排除频繁检查让出的长渲染：只要每次检查的间隔都短于 50 毫秒，它就不会被记为长任务。
    - 没有这个字段：未知，不等于 0。系统不支持、读取失败或缓冲记录可能不完整时都不带。
- `messageBuildMs` 是任务页解析 Markdown 和生成消息列表数据的用时。`cryptoMs` 是设备连接签名和验签的用时。
- `phase` 和 `phaseMs` 给出下表各阶段中累计耗时最大的一项及其毫秒数。并列取表中靠前的一项。全部为零报 `none`，未采到完整计时则两项都省略。各阶段和上述两项同步计时互斥，嵌套工作只计入最内层，范围是两次心跳之间的整段时间（含正常的首秒和短任务）。不能从 `longTaskMs` 直接扣减。长任务覆盖多而 `unclassifiedMs` 仍接近 `durationMs` 时，继续查传输帧解码、请求结果处理、垃圾回收和其他同步原生调用。

| 阶段 | 计时范围 |
| --- | --- |
| `home_restore` | 首页列表缓存解析和规整 |
| `home_build` | 首页分组、排序、展示数据和筛选索引构建 |
| `store_notify` | 任务数据和首页列表的同步更新通知，不含之后调度的渲染 |
| `code_lex` | 代码块分词，不含着色文本的排版 |
| `history_fit` | 历史快照写盘前的裁剪、消息整理，含读取待写快照时的整理 |
| `history_json` | 历史视图与会话磁盘缓存主体的 JSON 解析和序列化 |
| `history_fs` | 历史和消息缓存同步检查文件、列目录、建目录、移动和删除，含等待同步原生调用的时间，不含异步读写等待 |
| `history_compare` | 历史刷新时逐条比较新旧内容是否相同 |
| `react_render` | React 执行的组件渲染、提交和副作用，含提交时在 JS 线程上做的原生布局，不含已单独计时的嵌套工作，也不含 Suspense 限速后由定时器补做的提交 |
| `frame_handle` | 分发设备连接消息，不含传输帧解码和请求结果返回后的后续处理。旧版本单独记为 `frameHandleMs` |

- `phaseLongestMs` 是 `phase` 那个阶段里最长一次调用的用时，不含其中已归到别的阶段的部分，同阶段直接嵌套的调用并入外层算一次；中间隔着别的阶段时，内外两层分开算。`phase` 为 `none` 时不带，没有这个字段表示未知。
    - 接近 `phaseMs`：时间几乎都花在一次调用上。`history_fs` 查那次系统文件调用为什么没有及时返回。`history_fit` 查单份快照的大小，以及线程当时是否没分到处理器时间或在回收内存。
    - 远小于 `phaseMs`：很多次调用累加而成，至少有 `phaseMs / phaseLongestMs` 次。查循环、批量清理或重复计算。
    - 进程被系统暂停的时间也会算进当时正在执行的那次调用，所以一次很长的调用不能单独证明是代码慢。
- `unclassifiedMs` 是 `durationMs` 减去上表各阶段和上述两项计时的总和，最低为 0，表示卡顿里至少有这么久没有归类。阶段计时含正常的首秒，所以实际未归类时长可能更多。没有 `phase` 时也没有这一项。
- `react_render` 在渲染器加载时接入。没接上时整条记录不带 `phase`、`phaseMs`、`phaseLongestMs` 和 `unclassifiedMs`，不会报成 0。

内存事件另带 `heapSizeMiBTotal`（JS 堆已向系统申请的容量）、`externalMiBTotal`（JS 对象持有的堆外内存）、`historyConsumerCount`（使用历史窗口的任务页数）、`storeSubscriberCount`、`historyMessageCount`（所有历史窗口和展开详情里保留的消息条数）和 `detachedCount`（没有页面在用的历史窗口数）。

`JS_RENDER_ERROR` 与 `JS_UNCAUGHT_ERROR` 的 `stack` 只含打包后的行列号，不含函数名、文件名和报错原文。默认保留 3 帧；`meta.reason` 为 `react_error_185`（更新层数超限）时保留 16 帧，因为前几帧通常是 React 和列表库内部，发起更新的调用方在更后面。`meta.component` 是错误冒出处最内层的页面边界，不等于循环起点；群聊页的 `group-latest` 是最新消息列表，`group-reading` 是从未读处开始的列表。布局回调、定时器里抛出的错误不经过页面边界，所以缺少这个字段不能排除列表。

#### 通话为什么以麦克风错误结束

`MOBILE_VOICE_CALL_DROPPED` 的 `action=microphone` 时，先看 `stage` 是哪条路径结束了通话：

| `stage` | 含义 |
| --- | --- |
| `startup_timeout` | 接通后 60 秒内采集没有就绪 |
| `start_failed` | 第一次打开采集就被拒绝 |
| `not_resumable` | 系统中断后不允许恢复，或等待恢复超过 15 秒 |
| `recovery_exhausted` | 自动恢复两次后仍然失败 |

- `reason` 是最后一次收到的采集失败，`source` 是同一串失败里的第一次；两者只记录收到了什么，不等于根因。恢复后，从未静音且未重连时收到的首个音频块起，满 10 秒再收到符合条件的块就重新计；中间静音或重连不暂停计时，再次安排恢复会重置起点。没有收到过失败时两项都不带。`startup_timeout` 带着原因时，那是超时之前的失败，不代表后来卡住的那次启动也是同一原因。
- 取值固定：`engine_configuration_changed` 音频引擎配置变化、`input_route_lost` 输入设备断开、`system_interruption` 系统中断、`system_resume_failed` 中断后恢复失败、`capture_overflow` 采集积压、`capture_interrupted` 安卓读取中断、`playback_failed` 播放失败（不含原地重启的旧版 iOS 安装包在引擎已停时，播放可能先于配置变化报错，所以不能排除后者；含原地重启的安装包把这种停机记为 `engine_configuration_changed`）、`audio_session_failed` 音频会话激活失败、`audio_engine_failed` 引擎启动失败、`permission` 预检通过后，音频错误被归类为权限相关、`watch_unavailable` 手表断开、`other` 未识别。
- `capturedAudioMs` 是通话最近一次请求打开采集之后收到的音频时长，静音期间收到的也算。每次请求都从零计，请求后因静音没有真正启动的也会清零；原生层自行恢复的不清零。为 0 表示那次请求之后没有收到声音，也可能是一直静音。

#### 手机附件上传停在哪一步

手机上传失败（`category=media-error`）的 `code` 只分大类，`phase` 是失败时所在的步骤，`reason` 是固定清单内的原因。两者都不含文件名、路径、地址和报错原文。

| `phase` | 停在哪里 |
| --- | --- |
| `token` | 取登录凭证 |
| `source` | 打开选择器、从相册或文件取出内容、读取大小。iPhone 照片的取出和格式转换也在这一步 |
| `preprocess` | 压缩图片、复核大小 |
| `upload` | 已交给上传函数，但它没有提供更细的步骤，例如群聊的自定义上传 |
| `connection` | 上传开始前核对账号、线路和大小限制 |
| `snapshot` | 为上传复制一份本地文件，并核对大小 |
| `digest` | 读取本地文件计算摘要 |
| `peer` | 直接传给电脑，含开始前对账号和线路的复核 |
| `encrypted` | 加密媒体通道 |
| `presign` | 向服务端申请上传地址 |
| `oss` | 把文件传到中转存储，或恢复之前没传完的中转上传 |
| `retain` | 上传完成后保存本地副本、加入输入框 |
| `unknown` | 上报处没有提供步骤 |

- 先直传再改走中转时，只记录最后失败的那一步，看不到直传为什么中断，也看不出有没有试过直传。加密通道失败后会再试一次直传：直传没有报错但仍没送达的，记 `encrypted`；直传自己报错的，记 `peer` 或 `digest`。
- `SOURCE_SIZE_CHANGED` 只说明复制出来的文件与上传前记录的大小不一致，此时没有发出上传请求。记录的大小可能来自选择器、格式转换或重新读取。`OSS_SIZE_LIMIT` 是文件超过中转上限，又没能直接传给电脑。
- `ENOENT`、`EACCES`、`ERR_PHOTO_*`、`ERR_FILE_NOT_EXISTS` 和 `ERR_FILE_NOT_READABLE` 指向本地文件读不到，`ERR_FILE_NOT_WRITABLE` 和 `ENOSPC` 指向写不进去。
- `IO_ERROR` 是安卓上传时的读写失败，连接断开和读不到本地文件都会报，不能单凭它认定是网络。报错里能认出系统错误时，会改记 `ECONNRESET` 等更具体的值。
- `*_OWNER_CHANGED` 是上传途中账号、线路或相关设置变了，这次上传因此失效。
- `UNLISTED_CODE` 是错误带了清单外的代码，`UNCODED` 是没有可识别的代码。两者增多时补清单，不要放行原文。
- 10 秒内相邻的两条只有 `phase` 和 `reason` 等都相同才会合并。页面、文件类型和大小不参与比较，合并后保留第一条的，所以不能用条数推断失败次数，要看 `repeatCount`。
- 没有 `sizeBucket` 表示这条记录没有可用的大小，不代表上传时也不知道。旧版本会把这种情况记成 `<1MB`，不能当作小文件的证据。
- 已经交给任务页发件箱的上传，失败时不经过这里，没有这条记录。

#### 远程桌面为什么退回截图画面

`RTC_MEDIA_FALLBACK` 的 `reason` 只取固定值：`transport` 连接失败或关闭、`candidates` 候选地址交换失败、`answer-timeout` 限时内没有完成应答处理（电脑没有应答，或手机收到后没能及时处理完）、`first-frame-timeout` 已连接但没有画面、`setup` 手机端建立连接时出错、`unsupported` 系统网页组件不支持、`capture-pending` 电脑还在等待屏幕采集就绪（只有网页查看器会报；iOS 原生查看器把它作为 `host` 返回，不记录）。`other` 是没有带原因或未识别的值。`transport` 与旧值 `failed` 同类，但保留原错误码，方便和之前的记录对照。电脑主动拒绝（`host`）和切后台不记录。

`first-frame-timeout` 另带两个固定值，取自手机每秒一次的连接统计，其他原因不带：

- `channel` 是超时前实际走的路：`direct` 直连、`relay` 中转、`unknown` 没来得及确认。
- `phase` 是超时前画面数据到过的最远一步：`not-growing` 连续两次统计之间没有新的画面数据，`receiving` 有新数据但没看到解码，`decoding` 已解出画面但没有显示，`unknown` 没有可比较的两次统计。`not-growing` 不能区分电脑没发、路上全丢，也可能是数据在第一次统计前就已收完。

#### 订阅确认在等什么

`MOBILE_RECOVERY_SLOW` 的 `action=subscribe` 时，`phase` 是达到 10 秒那一刻，页面仍未确认的订阅走到了哪一步。它只取下表的固定值，不记主题、任务或设备。那一刻若已全部确认，两个字段都不带。

| `phase` | 能说明什么 | 不能说明什么 |
| --- | --- | --- |
| `not_held` | 手机此刻没有登记这项订阅 | 为什么没登记 |
| `superseded` | 只剩已作废的请求还没结束，没有新请求接替。一次请求会带多个主题，只要其中一个被释放，整次请求就作废，即使本页等的主题没变 | 电脑是否收到过旧请求 |
| `no_activity` | 已登记，但没有请求在进行，也没有下面几种电脑状态 | 之前为什么停下 |
| `peer_unresponsive` | 没有有效请求，电脑正被判定为无响应 | 电脑真的停了，或这就是等待的原因 |
| `peer_reconnecting` | 没有有效请求，仍在等电脑重连的宽限时间内 | 同上 |
| `peer_retry_wait` | 没有有效请求，恢复流程在等下一次重试 | 同上 |
| `peer_recovering` | 没有有效请求，恢复流程在排队或运行 | 恢复流程卡在哪一步 |
| `peer_link_opening` | 没有有效请求，正在与电脑握手 | 握手是否已送达 |
| `round_inconclusive` | 有请求还没结束，但发起方眼下不能确认它，手机无法判断并入的其他等待方能否确认。例如被释放的主题早已确认、不在这次请求里 | 请求有效或作废，也不能说明它走到了哪一步 |
| `link_recovery` | 请求已开始，还在等发送前的链路恢复 | 链路为什么要恢复 |
| `before_handoff` | 链路恢复已结束，本次尝试还没通过连接层的发送前检查 | 是在等连接、排队还是被限流 |
| `handed_off` | 本次尝试至少通过了一次发送前检查，还没收到写出回调 | 请求没有写出（Agent-Net 要到有结果时才回调），或后面不会再检查 |
| `write_reported` | 收到过写出回调 | 请求已完整写出、已送达，或电脑欠一个回复。Agent-Net 会话被替换后等待重开时也是这个值 |

- 只有发起方仍能确认的请求才报 `link_recovery`、`before_handoff`、`handed_off` 或 `write_reported`。判断条件与实际发送和确认相同：本次请求的主题全部仍被持有，发起方要的主题都没有失效，连接和后台释放批次也没有变。
- `peer_*` 是电脑状态的快照，只在没有有效请求时才看，不是等待原因的结论。
- 有多项订阅未确认时，只报表中排在最前的一项。
- `retryCount` 从本次等待开始计，包括手机重新发起的轮次和订阅超时后的重发，链路恢复没完成就结束的轮次也算在内。它不是网络上的实际重发次数。各项订阅先分别计算再取最大值，所以可能与 `phase` 来自不同的订阅。确认、释放或换账号后从零计。
- 不上报「电脑是否回过其他请求」。手机本地生成的错误和真实回复在这一层分不清，直连通道的回复也不经过这里。

新增事件沿用原有开关、同意状态、账号隔离、脱敏及重试机制。同一错误码每分钟最多记录一次。事件只带受控码、固定说明和数值或状态摘要，排查时不补传聊天正文、设备名、文件名和媒体地址。

电脑的 `SYNC_NOT_CONNECTED` 先看 `meta.code`，不要按 `reason` 筛：经过文案映射的同类失败没有 `reason`。没有 `meta.code` 的是其他链路错误（如 `reason=LINK_NOT_OPEN`）或旧版本。`LOCAL_LINK_DOWN` 是本机连接断开，`PEER_UNREACHABLE` 是没有确认对方离线、且拨不通（本机到中继断开时无法确认对方是否离线，也归在这里，因此 `disposition=relay-down` 时不能当作对方在线的证据），`OTHER` 是其余情况。只有 `PEER_UNREACHABLE` 带下列字段，取值都来自固定清单：

- `phase`：最近 120 秒内最后一次失败拨号的原因。对方连进来或拨通后记录即清除。`NO_RECENT_DIAL_FAILURE` 表示没有这样的记录，`unknown` 表示取不到拨号状态，两者都不能当作拨号正常。`NATIVE_CONNECT_TIMEOUT` 只说明拨号没有成功完成：期限内没有应答、连接已建立但本机初始化超时，或期限未到但连接已从本机引擎消失，都会报它，不能据此判断问题在哪一侧。`NATIVE_CONNECTION_CLOSED` 也包括本机不再接受该对端的情况。`CONNECTION_LIMIT`、`STREAM_LIMIT`、`PEER_NOT_ADMITTED`、`CONNECT_FAILED` 等由本机引擎直接返回，先查本机。`OTHER` 是清单外的原因。
- `disposition`：本机到中继的状态。`relay-down` 表示那次拨号失败时已断开；`relay-udp`／`relay-websocket` 是当时主进程最近收到的通路，切换前后可能差一拍，刚连上中继、还没收到通路状态时也会记成 `relay-websocket`，要看多次失败是否一致，不能凭单条判断。没有近期失败记录时取上报时的状态。它只描述本机一侧，不代表对方到中继的通路，也不代表那次拨号实际走了这条通路（可能先试局域网，或在本机就被拒绝）。
- `connection`：上报时本机是否还连着别的设备。`no-other-peer-linked` 也可能只是没有别的设备在线，不能单独说明本机有问题；`other-peer-linked` 也可能只是局域网直连，不能排除本机外网断开或对这一台的连接出错。
- `attempt`：那次失败时未成功拨号的累计次数，取分档下界（1、5、20、100），不是严格的连续失败次数：拨号途中已由其他连接接通的也计入；连接建立或目录不再显示对方在线时清零。
- 10 秒内相邻的同类记录会合并，只更新时间和 `repeatCount`，`attempt` 和 `connection` 沿用第一条的取值；`phase` 或 `disposition` 不同的不会合并。

电脑的 `SYNC_BACKPRESSURE` 看 `meta.code` 区分卡在哪一层，取值来自固定清单，没有这个字段的是旧版本：

- 本机请求队列：`LOCAL_QUEUE_EXPIRED` 排队到期仍未轮到，`LOCAL_QUEUE_FULL` 队列已满，`SYSTEM_SUSPEND` 排队时电脑休眠，`RELAY_PROBE_PAUSE` 正在核对中继是否连通，`SESSION_QUEUE_EXPIRED` 等待直连会话时到期。
- 本机发送：`EXPIRED_BEFORE_WRITE` 已轮到但没能写出，`PEER_SEND_BUFFER_FULL` 发给这台设备的未确认数据已满，`SOCKET_SEND_BUFFER_FULL` 共享连接的发送缓冲或突发额度已满，`SESSION_SEND_BUFFER_FULL` 直连会话的发送缓冲已满。
- 对端：`REMOTE_EXECUTION_QUEUE_FULL` 对方的执行队列已满，`REMOTE_REPLY_TABLE_FULL` 对方在兼容连接上等待回复的登记已满。后者若长时间持续，先看对方版本：旧版本不会自动清理已作废的登记，重启对方应用可恢复。
- `OTHER` 是其余情况，包括对方数据库繁忙。`LOCAL_QUEUE_EXPIRED` 只说明本机没有轮到它，占住名额的可能是对端不确认或某个慢请求，不能据此断定是本机的问题。

电脑的 `SYNC_FAILED` 先看 `meta.reason`。没有对应连接错误码的失败也会带固定原因，清单外的错误只记 `UNCLASSIFIED`，不记原文；没有 `reason` 的是旧版本。

- `METADATA_SCOPE_CHANGED`：读取远程模型目录期间，读取的前提变了，结果作废。`meta.code` 说明变了什么：`SOURCE` 只有目录来源变了，自动重读一次后又变；`TARGET_FENCE` 这台设备的访问被撤销、拒绝或断开；`LOCAL_PRECONDITION` 本机不再允许这次读取；`SESSION_BOUNDARY`、`OWNER`、`ENDPOINT` 是登录状态、账号或服务地址变了；`ALL_TARGETS` 是所有设备的目录缓存一起清空；`NONE_DETECTED` 是没看到变化；`UNKNOWN` 是没有取到。同时变了几项时，按“登录状态、账号、服务地址、全部清空、设备访问、本机条件、目录来源”取最前一项。多个窗口合并等待同一次读取时，会一起失败并共用一个变化类型：有等待方看到具体变化就记具体变化，不会被 `NONE_DETECTED` 盖掉；各自看到的具体变化不同时，记后处理的那个。所以某个窗口报出的变化，可能发生在另一个等待方。
- `MODEL_VISIBILITY_NOT_READY`：对方的目录还没准备好，或给出的有效期已过。`REMOTE_AGENT_UNAVAILABLE`：远程模型暂不可用，包括本机同时进行的目录读取过多。这两种由对方返回时，`meta.code` 是 `OTHER`（`maker:model-catalog:read` 除外，见下文）；由本机抛出时没有 `meta.code`。
- `DEVICE_LINK_CONTROL_DISABLED`、`DEVICE_LINK_STANDBY`、`PERMISSION_DENIED`：本机关闭了对这台设备的控制、连接归本机另一个实例，或当前账号不能使用设备互联。
- `UNSUPPORTED_CAPABILITY`、`FILE_PEER_CANCELLED`、`REMOTE_DAEMON_OUTBOUND_FAILED`、`ABORTED`：对方版本不支持、直连已取消、后台服务没有给出原因、请求被取消。
- `reason=NOT_FOUND` 时，`meta.code` 为 `NO_LOCAL_HANDLER` 表示对方在线但没有注册这项操作，`SESSION_NOT_FOUND` 表示对方回答任务不存在，处理期间对方切换账号也会这样回答。`SESSION_NOT_FOUND` 只认一种固定文案，其他“任务不存在”的写法仍记成 `OTHER`，看占比时不要当成全部。
- `meta.channel=maker:model-catalog:read`（经任务电脑读取模型目录）另看两项，取值都来自固定清单，没有 `meta.kind` 的是旧版本：
  - `meta.kind` 是读的哪一项。前缀 `share-` 表示来源是别人分享的供应商，`device-` 是自己的另一台电脑；后面是 `providers`、`providers-live`（发送前核对）、`providers-group-status`、`capabilities-<引擎>`、`agent-status`、`available-agents` 或 `plugin-engines`，清单外记 `capabilities-other` 或 `other`。不带前缀的 `locations` 是来源列表，`retry-share` 是用户手动重试，`other` 是清单外的操作。不记是哪个来源：同一台任务电脑上的两个来源，只有完整的 `meta.kind` 和其余分组条件都相同时才会合在一起，`share-` 与 `device-` 始终分开。只上报失败，某一项没有记录不能证明它读取成功。
  - `meta.code` 只在连接错误码是 `IPC_ERROR` 时按下列清单分类；认不出时沿用其他通道对 `IPC_ERROR` 的取值，都不匹配时为 `OTHER`，包括来源自己给出的其他文案。`INVOKE_TIMEOUT` 这类外层错误不带 `meta.code`：
    - `SOURCE_NOT_LISTED`、`SOURCE_UNLISTED_DURING_READ`：来源在读取前或读完时不在任务电脑的可用列表里。离线、关闭远程控制、分享暂停和移除都会这样，不能当作已被移除；后者还会盖住来源本来返回的失败。
    - `SOURCE_DIRECTORY_DEGRADED`：来源列表暂时不完整，无法判断来源还在不在。
    - `SOURCE_ACCESS_REFUSED`：来源拒绝访问或关闭了远程控制。分享来源的拒绝多半先变成 `REMOTE_AGENT_SHARE_UNAVAILABLE`。
    - `SOURCE_READ_REJECTED`：来源返回了其他失败。
    - `SAME_ACCOUNT_REQUIRED`：不是同账号控制。`CATALOG_ACCOUNT_CHANGED`：任务电脑换了账号，或当时没有可用的账号数据。
    - `REMOTE_AGENT_SHARE_*`、`DEVICE_LINK_*`：任务电脑返回的错误码。`DEVICE_LINK_TIMEOUT`、`DEVICE_LINK_DEVICE_OFFLINE` 这类多半说的是任务电脑到来源这一段，不能当作任务电脑离线。
  - 按读取项拆开后，每个周期的条数会比旧版本多。一个周期最多 64 个分组，占满后其他通道后到的新失败也只计入本机汇总，不上报。
- `meta.channel=device-link:remote-desktop:v1`（主窗口里的远程桌面入口，不含远程桌面窗口自己的请求）另看两项，取值都来自固定清单，没有 `meta.kind` 的是旧版本：
  - `meta.kind` 是请求项。`capabilities`、`screens`、`sessions` 是后台探测，没打开远程桌面也会发；`forceStop`、`lockScreen` 是用户操作；`other` 是清单外。
  - `meta.code` 只在连接错误码是 `IPC_ERROR` 时按下列清单分类，认不出时沿用其他通道的取值，都不匹配为 `OTHER`：
    - `HOST_NOT_SUPPORTED`：对方是没有远程桌面功能的 Host（旧版本，或没有随正式桌面应用安装）。它上线时会声明未开启，正常不会被探测。出现时先查发起方当时有没有拿到这个声明。
    - `DESKTOP_DELEGATED_TO_DAEMON`：对方已把远程桌面交给后台服务，请求却送到了主程序。`REMOTE_DAEMON_NOT_CONNECTED`：对方主程序转交时，后台服务已断开。
    - `DESKTOP_UNAVAILABLE`、`DESKTOP_DISABLED`：对方没开远程控制或远程桌面，或不允许这台电脑。对方关着远程桌面时，`capabilities` 会正常返回未开启，不算失败。
    - `PEER_COMMAND_FAILED`、`PEER_COMMAND_MISSING`：对方处理请求时，要用的本机命令执行失败（含没有执行权限），或命令不存在。
    - 其余 `DESKTOP_*` 与 `INVALID_REQUEST` 是对方返回的错误码原值。
  - `capabilities` 得到 `HOST_NOT_SUPPORTED` 时，入口显示不支持，并保留到对方重新上线、版本或远程桌面开关变化时再查；期间只断过连接的，重连后按下面的 5 分钟缓存处理。旧版本分不清不支持和出错时，仍按出错处理。
  - `capabilities` 因其他原因失败时，除检查中断、离线和要求加密这三类外，结果缓存 5 分钟。没有 5 分钟定时器：过期后，入口下一次重新渲染时才会再查。所以同一台设备隔 5 分钟多出现一条，不代表用户在反复点击。
- 失败按窗口、设备、操作、通道、集合（或模型目录的读取项、远程桌面的请求项）和连接错误码分组，每个统计周期（最长 30 秒）每组只报第一次。没有连接错误码的失败同属一组，所以条数不是失败总数，同一周期里后出现的其他原因不会报出。
- 10 秒内相邻的同类记录会合并进 `repeatCount`，`reason` 或 `meta.code` 不同的不合并。和旧版本比总量时，要按 `repeatCount` 累加，不能直接比条数。

手机的 `sync phase failed` 先看 `reason`，外层错误码会把多种原因并在一起：`SYNC_FAILED` 可能是 `SYNC_NOT_FOUND`（电脑上没有这个任务）、`SYNC_UNRESPONSIVE` 等，只有 `reason` 也是 `SYNC_FAILED` 才是未识别的错误。这类事件按错误码、阶段和 `reason` 的组合限频，通常每种组合每分钟最多一条；限频表只保留最近记录的 32 种组合，超出后最早的会被淘汰，同一分钟内可能再记一次。原因分得更细后，条数也会变，不能直接和旧版本比。外层为 `SYNC_CHANNEL_NOT_ALLOWED` 时，`reason` 只按固定文案区分来源：

- `SYNC_ENCRYPTION_REQUIRED`：电脑要求使用加密连接，拒绝了从旧连接发来的请求；不代表加密连接已经建好。
- `SYNC_UNTRUSTED_TRANSPORT`：建链时，手机未能核实电脑回执里的连接方式证明。
- `SYNC_TRANSPORT_DISABLED`：手机当前的连接设置不允许使用这条连接，或发送时账号、线路已切换。
- `SYNC_CHANNEL_NOT_ALLOWED`：没有细分的拒绝，包括电脑不支持该操作，以及文案对不上的情况。

电脑的后台服务在线，但转发请求或等 Cindy 主程序回复时出了问题，外层仍是 `SYNC_FAILED`，`reason` 按后台服务的固定错误值区分：

- `SYNC_PEER_APP_DISCONNECTED`：主程序没有连上后台服务。可能是没开、已退出或两者断开，单凭这个值分不出是哪一种。
- `SYNC_PEER_APP_UPGRADING`：主程序或后台服务正在升级。
- `SYNC_PEER_APP_SWITCHING`：主程序被新的连接接替、后台服务正在停止，或刚接上还不能处理请求。
- `SYNC_PEER_APP_TIMEOUT`：后台服务没有按时等到主程序的回复，不能确认主程序是否收到或执行过请求。手机收到它时不会像 `SYNC_INVOKE_TIMEOUT` 那样立即重发订阅。

`SYNC_PEER_APP_DB_NOT_READY` 表示请求已到 Cindy 主程序，但当时没有打开的账号数据库，例如刚启动、正在换账号或已退出登录。`SYNC_IPC_ERROR` 表示收到了电脑返回的错误，但没有更细的分类。

`SYNC_BAD_REQUEST` 表示中转服务或连接层认为请求格式不对。

手机新建任务页的 `project catalog read failed` 用同一组 `reason`，没有 `reason` 的是旧版本。一次读取最多请求 3 次，只在全部失败后记一条：`reason` 是最后一次的原因，`durationMs` 是含重试等待的总时长，`retryCount` 是连续失败的读取次数，不是请求次数。所以约 30 秒的记录可能是先超时、再被立即拒绝，不能只凭 `reason` 排除超时。

### 排查 Android 进程退出

在 `cindy-diag-event` 查 `NATIVE_*`，解析 `msg`。同一退出用 `meta.code` 关联手动 `cindy-client-log` 里的 `exitId`。这是单次退出标识，不能据此识别反馈人。用事件 `ts` 判断退出时间，上传批次、客户端会话和版本可能来自后一次启动。

- `meta.reason/status` 记录退出原因和系统状态，`signaled` 且状态为 9 表示 SIGKILL。单凭信号不能推断谁终止了进程。`foreground` 由系统进程重要性推断，`sizeBucket` 优先取 PSS，缺失时取 RSS。新原生包在 `low_memory`、`signaled` 与 `native_crash` 的 `meta.stage` 附带固定枚举的进程分类 `process=main|webview|other|unknown`（`signaled` 含信号名时拼为 `SIGSEGV|process=main` / `SIGKILL|process=webview`）。
- `meta.kind` 区分 `java_frames`、`anr_frames`、`anr_native_frames`、`native_frames`、`native_tokens`、`unavailable` 以及原生 trace 状态 `native_trace_<state>`（`missing`、`failed`、`truncated`、`mismatch`、`no_frames`、旧包 `invalid` 及细分枚举 `invalid_gzip`/`invalid_text`/`invalid_wire`/`invalid_pid`/`invalid_tid`/`invalid_signal`）。查看 `stack` 中的类、方法、行号或信号、库、符号。原生符号仅为线索，没有调用顺序保证。`_truncated` 表示上传投影已截断，最多 16 行、1200 字符。缺少栈不能排除崩溃。
- `native_crash` 和 `signaled(11)` 首次为 `native_trace_missing` 时，原生在退出后 72 小时内最多补读 3 次，间隔至少 60 秒，每次刷新最多补读 4 条。Android 自动诊断已开启且隐私授权允许时，前台按原生返回的最近到期时间安排单次检查。后台暂停，回前台检查是否到期，换账号、关闭自动诊断、撤权或销毁控制器会取消检查。
- 自动同步和手动上传只有成功读取原生记录后才更新到期时间，成功读到空列表会取消检查。前台检查遇到正在进行的同步时，等它结束后再判断是否需要重排。授权暂时未知或读取失败时保留已有到期时间，延后 60 秒复核一次，仍失败就等下次回前台或另一次同步。时钟回拨只重新计时，不重置复核次数。没有补报不能证明系统没有生成 trace。
- 只有 JS 能保留的帧或白名单 token 才提前结束补读。只有失败标记时，本地保留最近一次具体原因，后续空流不会清掉它。原生返回的时间没有推进时，避免重复扫描，改在窗口结束后同步一次。前台定时器晚到或后台跨过截止时间后回前台，也能拿到保留的原因。已自动上报为 missing 的退出用同一 `meta.code` 补报一次 `level=info`、`code=NATIVE_EXIT_TRACE`，不增加自动上报的崩溃计数。手动上传仍可包含已报退出。
- GZIP 压缩输入和解压输出各限 4 MiB，校验到流末尾后才使用结果。SIGSEGV 仅在同一 protobuf 记录里确认 PID 与退出进程匹配、信号为 11，且原始前缀没有 ANR 头、冲突 PID 或其他致命信号时允许 token 回退。纯文本、无 PID、无信号等未确认归属的情况只报固定失败标记。两种原生退出在提取 token 前都按完整可打印串检查凭证和边界，含凭证特征、超过 512 字符或被 8 KiB 前缀截断的串整段丢弃。库名和符号只能作排查线索。
- `meta.action` 如 `active>background|home>session|heap=high|age=4s`，依次为最近三次应用状态、四个页面类别、Java 堆已用占上限比例和样本距退出秒数。内存分档 low、mid、high、critical 的下界分别为 0%、50%、75%、90%。状态和页面各自按时间排序，不能逐项配对。缺少字段表示无可用样本，不能用重启后的页面补齐。若墙钟回拨或时间无效，无法确定的年龄标为 age=u，无法确认的 start 或 sample 分别标 u；仍保留同一进程摘要中可验证的版本、OTA、现场和资源线索。
- 自动诊断与隐私同意均开启后采样。前台每 30 秒刷新，页面变化合并到至少 5 秒一次，状态变化至少间隔 1 秒，后台停止 JS 周期采样，由原生每 60 秒补采、最长 30 分钟，实际工作触发的刷新至少间隔 10 秒；后台期间连接变为已停止时立即采样，因为后台定时器可能不再触发。Android 11 起通过系统进程摘要关联，Java 未捕获异常另随本进程待处理记录保存。系统查询与本地历史分别最多 24 条，本地保留 7 天，系统实际返回可能更少。

- `meta.component` 是退出进程的版本、build、OTA UUID（去掉短横线）或 embedded，附带进程启动估算时间 start、现场采样时间 sample、首份摘要生成时间 summary。事件 ts 是退出时间，reportMs 是本轮编码尝试时间，均为 Unix 毫秒。unknown、u 或字段缺失表示不可用。批次版本是补报上下文，不能回填退出版本。自动结构化事件沿用入队 11 项、发送 12 项的元数据预算。优先保留退出标识、版本、异常类、原因、状态、现场及证据分类。发送时保留本次 reportMs 和已有 repeatCount，满额时先省略 source，再省略 sizeBucket，手动诊断日志仍可查看这两项。
- `meta.phase` 为资源线索。cpu 的两项是同进程 CPU 时间增量和对应的单调观测时长，bg 是采样时已连续观察到的后台时长。svc 是本进程聊天、后台工作、上传服务的观察结果，link 是设备连接状态。win 是 JS 工作窗口时长。q 给出采样开启后观察到的 HistoryDiskStore 未完成写请求数和窗口峰值，rc 是中继重连成功数，retry 是连接失败并返回正重试间隔的次数。io 是已完成的缓存文件写入和替换的最大观测耗时，to 仅计明确的超时错误，没有完成写入时两者都未知。不能依据资源超限原因或 PSS 推算 CPU。
- 后台样本另带 `thr`、`js`、`by`、`top`，只取固定值，不记线程名原文。
  - `thr` 是采样窗口内占 CPU 最多的线程类别，按线程名前缀归类。漏读或已退出的线程用掉的 CPU 如果落在取整容差内，`thr` 仍会给出类别，占用很低的窗口里可能不准。`inherit` 是与主线程同名，或与 Expo 队列线程同名、但不是 Expo 自己创建的队列的线程，疑似没有自己命名而沿用了创建者的名字，不能单凭它认定来源；读不到 Expo 队列的线程号时，同名线程都记在 `expo`；由其他线程创建的未命名线程会记在创建者那一类。`net` 含 OkHttp（包括 TapSDK 自带的一份）与 Agent-Net；系统只保留含点线程名的末 15 个字符，OkHttp 请求与 WebSocket 线程靠末尾的 `/...` 识别，HTTP/2 连接线程只剩域名，仍记在 `other`。`tap` 是 TapSDK 的 Java 网络线程，`pool` 是未命名的 Java 线程池，`cindy` 是本仓其他原生模块，`other` 是清单外。旧原生包没有 `inherit` 至 `cindy` 这几类，这些线程和名字含网址的 OkHttp 线程都记在 `other`；0.1.90 之前的包也把 Agent-Net 记在 `other`。
  - `js` 是 JS 线程的 CPU 毫秒数，取分桶下界，不是百分比。`by=native` 表示原生定时补采，此时 `link` 沿用最近一次 JS 采样，不是实时状态。连接停止时立即采到的 CPU 可能都是停止之前的，要看停止后的下一个样本，并确认期间没有重连：重连后 JS 没有成功刷新时，原生补采仍会沿用 `link=stopped`。
  - `top` 的两项是进程内最忙的单个线程占进程 CPU 的比例，以及它自身 CPU 中内核态的比例，取 0、25、50、75 的下界。以下情况记 `u/u`：进程 CPU 没有增加，本次有线程没读到，漏掉的 CPU（含取整容差）可能超过最忙线程，最忙线程不属于 `thr` 那一类，或并列最忙的线程读数不同。分母是这个窗口的进程 CPU，不是时长，要先看 `cpu` 两项确认占用确实高；内核态比例只提示方向，不能单独证明线程在反复进入系统调用或在自身代码里循环。
  - 线程统计出错时只丢这一次的四项，其余现场照常记录，本机系统日志记 `stage=thread-sample` 与异常类名。因此写 c4 的包里，后台样本缺这四项就表示统计出错。
- 上述资源数值取分桶下界。时长桶（毫秒）为 0、1、10、100、1000、5000、15000、60000、300000、1800000，计数桶为 0、1、2、4、8、16、32、64、128、256。窗口不等长，不用两个下界计算精确占用率。
- `meta.stage` 在系统 ANR 时记录 `trace`、`timeout`、`wait`、`owner` 与可选 `state`（旧包记录不含 `state`）。`trace` 区分 `available`、`missing`、`failed`、`truncated`（流式扫描上限 1 MiB，命中目标进程结束标记即停；截断时丢弃未换行尾行）。`timeout` 从系统描述前缀（含 `bg anr:`/`anr:`/`user requested after error:` 包装）或已核对进程归属的 trace `Subject:`/`Reason:` 头提取固定枚举（`input`/`service`/`broadcast`/`provider`/`job`/`unknown`，裸 `anr`/`bg anr` 仍记 `unknown`）。`wait` 来自主线程明确等待线索或顶帧（`monitor`/`object`/`park`/`binder`/`idle`/`sleep`/`unknown`），只有同一进程段明确指向的持锁线程才标 `owner=matched` 并以 `owner: at` 区分其栈帧。`state` 记录主线程 ART 状态或解析结果（`runnable`/`blocked`/`waiting`/`native`/`sleeping`/`suspended`/`gc`/`native_dump`/`pid_mismatch`/`no_main`/`unknown`）。主线程缺少 Java 帧时仅保留受白名单约束的原生相对帧（`kind=anr_native_frames`，不传路径与符号）。旧记录缺少可信标志、或 `state` 为 `pid_mismatch`/`no_main` 时不解析原文，JS 卡顿不作为 ANR。
- 手动诊断日志对应字段为 origin、summaryMs、work、anr、scene 和 trace。原始系统描述和 trace 不上传。自动上传还会过滤线程名和源文件名，读取旧记录和跨账号切换时重新检查授权与记录归属。

## 手机诊断日志

- 日志后台只接收白名单投影，上传不得读取详细 Debug 文件。发送给电脑任务属于用户主动导出，不是日志后台的另一条通道。
- `request_phone_diagnostic_logs` 只在本机当前任务请求：目标限声明 `phone-diagnostics-v1`、发来当前消息且正在查看该任务的同账号手机；共享任务访客、受限控制端、远程任务与插件不支持。工具立即返回，不等待上传；只有用户每次在手机卡片上点「上传」才发送，拒绝、掉线或旧版本不发送。
- 只打包用户所选时间段内 `cindy-debug/` 中已落盘且经 `mobileDebugRecord.ts` 脱敏的完整记录，不读其他文件。压缩包作为普通附件发回该任务，优先直连，否则用普通附件云中转，不进日志后台；到达后供该任务的 Agent 和模型读取。缓存压缩包发送结束即删，冷启动清理残留。改变触发条件、接收方、读取范围或传输路线须经维护者确认。

### 排查 iOS 长按语音浮层提前消失

在手机诊断附件的 `voice` 记录里，按 `holdId` 串起同一次长按。先看 `hold-to-talk started` 的 `nativeDiagnostics`。新原生包已接入监听时是 `active`，未监听是 `inactive`，旧包可能显示 `unsupported` 或缺少字段。没有这条开始记录时也可以单独查 `hold-to-talk native interruption`，它不依赖输入框的回调。

- `source` 区分触摸被取消（`touchCancelled`）、手势取消或失败（`gestureCancelled`、`gestureFailed`）、视图离窗或换窗（`windowDetached`、`windowChanged`）、离窗时抬手（`releaseWhileDetached`）、应用进入后台（`appBackground`）和系统音频中断（`audioInterruption`，有时带 `audioReason`）。
- `touchElapsedMs` 从触摸开始算，`nativeElapsedMs` 从原生浮层启动算。浮层动作的 `elapsedMs` 从 JS 处理开始事件算。原生中断时的 `targetInWindow` 与 JS 观察到的 `targetDetached` 可能不同。
- `touchCancelled` 带 `resumed: true` 表示录音没有结束，浮层已改为点按操作，之后的 `overlay action` 是用户的选择。没有 `resumed` 时仍按中断收尾，旧原生包全部如此。
- `hold-to-talk started` 和触摸中断都带触摸信息，供正常与被取消的长按对照：`touchX`、`touchY` 是窗口坐标，`touchTravel` 是离起点的最大位移，`touchRadius` 是最大接触半径，`touchCount` 是同时触摸的最大数量，`windowWidth`、`windowHeight` 是窗口尺寸。不记录触摸轨迹。
- `overlay action` 中的 `interrupted` 最后可能得到 `cancelled`，与主动选择 `cancel` 分开统计。只有旧记录时无法反推原生中断来源。
- 长按控件被移除后，模块仍按完整会话编号传递收尾动作，日志只保留短编号。若看到 `windowDetached` 和 `targetDetached=true`，检查已启动的采集是否有 `stop requested` 和最终结果。若只有 `start failed` 且阶段为 `microphone`，另查前一次结束提示音和本次音频会话激活，避免混作手势中断。
