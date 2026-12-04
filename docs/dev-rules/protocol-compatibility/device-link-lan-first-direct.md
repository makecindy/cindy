# Device Link 局域网优先直连

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

可靠链路的 `link-open/link-accept` 增加可选能力 `direct-link-v1`。双方均支持且已完成
现有授权与可靠握手后，字典序较小的 deviceId 后台发起 WebRTC DataChannel；信令通过
既有 relay `push` 的 `device-link:direct-signal` channel 发送，含 offer/answer/close、
随机通道 ID 及两端当前 transport stream。客户端验证账号范围、双方能力、链路就绪与
stream 匹配后才处理；信令不进入业务可靠 FIFO，也不走直连。超时或信令丢失由独立退避
重试恢复，普通业务继续走 relay，不产生新 invoke 白名单权限或服务端协议版本。

直连重试保留 5 / 10 / 20 / 40 / 60 秒的指数退避档位，每次在当前档位的 80%～100%
区间随机错峰（含 60 秒封顶档），避免多个 peer 同时失败后集中重新协商。平均间隔约为
原固定档位的 90%；稳定连接满 60 秒后重置退避，撤权、断链或停止时仍取消待重试。

本机网络变化会将正在退避的发起端重置到首档；接收端没有主动重试计时器，
现有信令不支持它唤醒发起端，因此保留一分钟上限，避免只升级一端时恢复变慢。
不新增信令字段或重试通道，也不触碰其它 peer 的已建立通道。
`notifyNetworkChanged` 表示本机网络提示，`urgent` 仅决定共享中转探测是否跳过冷却；
Desktop 的普通提示与 Mobile 的 urgent 换网提示都会重置已有直连退避。
`confirmRelayForPeerTimeout` 只进入共享中转探测，不触发该重置，避免单 peer 超时
改变其它 peer 的退避。两者共用同一中转探测计时器与清理路径。

| 输入 / 直连状态 | 已停止 | 正在退避 | 协商中 / 已连接 / 排队 |
| --- | --- | --- | --- |
| 本机换网（普通或 urgent） | 无动作 | 取消原计时并从首档重试 | 保留现状 |
| 单 peer 超时确认 | 无直连动作 | 保留原退避 | 保留现状 |

退避与直连状态仍只由 `DirectLinkNegotiator` 持有；共享探测状态仍由客户端的
`probeRelayAfterHint` 与 `clearNetworkProbe` 管理。重复换网提示重置已有退避计时器，
不叠加尝试；探测已在途时仍允许换网提示重置直连退避。停服后的提示不复活连接。
回归见 `client.test.ts` 的三种恢复入口：真实客户端在 40 秒退避时收到提示，
普通与 urgent 换网五秒内重新尝试，单 peer 提示不提前尝试，控制链路与 socket 保留。


Desktop 直连数据进程短期内两次启动失败或崩溃后，保留中继回退，并按 1／2／4／5 分钟
（封顶 5 分钟）冷却重建。冷却到期不主动启动进程，只有仍通过原有授权与 stream 校验的
直连需求才会按需重建；并发需求共用一次启动。冷却按单调时钟计算，不被校时回退拖长。
进程稳定运行 60 秒后清除旧失败计数。
暂停／撤权期间不补建旧会话，不重启共享 WebSocket 或重放业务命令；单测见 Desktop
`device-link/__tests__/directLink.test.ts`，不以测试通过代替真实 native 崩溃原因调查。

直连容量是本机传输资源预算，独立于供应商组的执行并发上限。Desktop 一个数据进程的所有
客户端（含跨区域连接）合计最多 64 个实际协商中／已打开的 peer；同账号设备与供应商分享
各保留 8 个名额，余下 48 个共享，因此单类最多 56 个。Mobile 维持原有 16 个、不设分类预留。
分类不赋予权限：分享仍须通过原有 capability、可靠握手和许可检查，见
[`provider-sharing-direct-execution.md`](../../product-rules/provider-sharing-direct-execution.md)。
`directCapacity.ts` 是预算与排队判据正本，Main/WebView bridge 与生成的浏览器 runtime
同步支持桌面硬上限；平台只能选择不超过它的预算，不增能力位、不改 relay 信令格式。

满额时业务继续走 relay；有界等待队列按类内 FIFO、类间轮转补建，不驱逐活跃通道。
释放名额后自动唤醒等待者，再次核验当前授权与 stream；入站 offer 最多保留 15 秒，
撤权／换代／过期后不得补建。失败尝试立即释放物理名额，重试状态不占直连容量。
每个客户端最多保留 256 个候选、同一数据进程最多 256 个等待者；无业务活动的失败／等待状态
按类型空闲阈值回收（同账号设备 5 分钟，供应商分享有业务负载后 60 秒、仅建链／目录态 15 秒；
正在进行的请求例外），新业务可以再触发尝试。同账号设备满额等待时每分钟检查长期空闲通道：
至少 5 分钟无收发、没有在途请求、接收处理或缓冲时才让出名额。供应商分享通道只由非轻量目录的
真实业务流量（如 `maker:remote-agent:v1`）刷新活跃时间或唤醒已回收路径，`maker:provider:list`、
`maker:get-capabilities`、`maker:provider:changed` 等目录／状态帧不续命、不唤醒；当同账号设备
或已有业务负载的分享 peer 遇到满额时，可即时按需回收共享池内一条已满足空闲阈值、无在途工作且
发送缓冲为空的分享通道（优先回收未发生业务负载的目录态通道，其次按最久空闲 LRU），且严格遵守
分类预留名额（`reservedPeers`），同时在满额期间忽略已被空闲回收的旧端访客在无新业务负载时的
重试 offer，避免互相驱逐循环。无压力时保留已建立的通道，分享许可续期不因本机空闲策略而换通道。
信令失联时，已经认证、完成可靠握手且健康的通道，在原同账号 grace 或分享 lease
剩余期内不参与这类空闲回收；共享池中其它在线客户端的等待者也不能提前打断该保留。
信令恢复后恢复原空闲公平规则；任一时钟到期、明确关闭／撤权或通道故障仍结束保留，
不续期、不扩大容量，也不允许离线建立新授权。等待者可能等到原期限结束或其它名额释放。
Desktop 还通过 `isPeerBusy` 接入 dispatch 的执行中请求和待发回包，不能把可靠帧已 ACK
误当作宿主业务已完成；这只阻止空闲回收，不延后 ACK 或阻塞后续 stop／steer／push。

匿名诊断仅记录固定 reason、kind、active/limit/queued、分类占用与预留数，以及完整 peer key 的 SHA-256 前 16 位；
每个 peer 的同一 reason 每分钟最多一次，不输出原始 scoped key、SDP、IP 或错误对象。
旧 Mobile 宿主没有 WebCrypto 时记 `peerHash=unavailable`，不退回明文 ID。容量满、队列满、
协商超时、网络失败、runtime 故障与空闲让出分别记录；不会把 `channel-closed` 猜成网络失败。
自建中转沿用已有签名 push 的不透明转发，不需改服务端；共享客户端测试、relay 测试和
`pnpm --filter @cindy/device-link-relay run interop` 同时验证。

本地容量／吞吐复现：`node scripts/direct-link-smoke.mjs <Chrome路径> --capacity`。
64 是本机浏览器压测后的初始桌面预算，不等于跨机器、长时间高负载或手机真机验收；
单 peer 帧／缓冲上限保持不变，更多 PeerConnection 会增加 CPU、内存和网络资源占用。
2026-11-02 的 Windows / Node 22.22.3 本机 Chromium 记录：64 条通道建立 541ms，
8 轮合计 52 MiB UTF-8 正文传输 3466ms，20ms 定时探针观察到最大延迟 78ms；第 65 条
释放后补建，其余 63 条保留原通道。这些是一次本机 fixture 测量，不作为生产性能保证。
另已通过共享客户端全套、桌面适配器与跨区域测试、自建 relay 测试／互通、两个独立
Electron 进程的 IPC/WebRTC smoke，以及 Desktop、Mobile 和共享包类型检查；真机长时压测待补。

数据通道 `device-link-v1` 只使用可靠有序 SCTP；同一完整 envelope 拆为不超过 16 KiB 的
二进制片，首字节 0/1 表示续片/末片，剩余字节是 UTF-8。单条最多 `MAX_FRAME_BYTES`，
重组有字节、分片数和超时边界；在原可靠层接收之前重组，序号、去重与 ACK 语义不变。
桥接在途字节与 SCTP bufferedAmount 一起参与背压，平台静默失效同样会触发原有中继回退。

旧端不声明能力，双方仍走 relay；只升级一端不会启用直连。Desktop 与 Mobile 均接入，
同账号远程供应商沿用这条共享路径；跨账号供应商分享和共享任务继续由 relay 逐帧授权。
不改数据库、服务端、Mobile 原生依赖或配置。Mobile 使用现有 WebView，iOS 的 WebKit
网络行为参考 [Apple TN3179](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy)。
平台不可用或系统阻止局域网访问时沿用 relay，不能阻断业务。真实跨设备、iOS/Android
前后台及系统网络权限的发布验收必须另记实测证据；浏览器本机 smoke 不等同于真机通过。
