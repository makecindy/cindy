# Agent-Net WebRTC 数据报加速通道（webrtc-datagram-v1）

> **日期**：2026-11-29
> **状态**：向后兼容增量能力（append-only）

## 协议约定

- **能力声明**：在已建立且端到端加密（Noise）的 Agent-Net 控制流（`0x43`）上，于通道经 `PortableSocket.adopt()` 胜出后追加声明：
  - 响应端（Desktop）：`{"rtc":["webrtc-datagram-v1","webrtc-responder-v1"]}`
  - 发起端（Browser）：`{"rtc":["webrtc-datagram-v1"]}`（仅向声明了 `webrtc-responder-v1` 的对端发起 offer，避免两个浏览器互相空发 offer）
- **原生引擎出站控制**：`packages/agent-net-native/src/engine.rs` 新增特性位 `relay-udp-outbound-control`，允许 `admit` 条目携带可选 `relayUdpSend: false`；保留入站 `relay_links` 映射（对端回退中转时仍可收包），仅将出站包交由 JS 经 WebRTC 发送。旧版原生二进制无该特性位时保持原有中转路径不启用。
- **信令载荷**（仅在对端也声明 `webrtc-datagram-v1` 后发送，全程位于 E2EE 控制流内，控制流单行缓冲上限放宽至 32 KiB）：
  - `{"rtcSignal":{"v":1,"id":"<attemptId>","action":"offer","sdp":"...","iceServers":[...]}}`
  - `{"rtcSignal":{"v":1,"id":"<attemptId>","action":"answer","sdp":"..."}}`
  - `{"rtcSignal":{"v":1,"id":"<attemptId>","action":"close"}}`
  - 响应端到达 WebRTC 会话容量时，可在拒绝 offer 的 `close` 中携带 `"reason":"capacity"`。发起端只在该信号匹配当前尚未打开的尝试时使用短退避。旧端忽略该可选字段，缺失或未知的原因仍按普通 `close` 处理。
- **ICE 白名单校验**：`offer.iceServers` 为可选字段，接收端强制按主机白名单校验（仅允许 `stun.cloudflare.com`、`turn.cloudflare.com`、`*.turn.cloudflare.com`、`*.cindy.app`、`*.cindy.com.cn`，拒绝原始 IP 字面量与未知域名）；缺失或非法时回落免费 `stun:stun.cloudflare.com:3478`。
- **ICE-TCP host 候选过滤**：`AgentNetWebRtcOverlay` 与 `createDomAgentNetRtcRuntime` 在 offer/answer 收发两端过滤 RFC 6544 `tcp` `typ host` 候选（`stripTcpHostCandidatesFromSdp`），保留全部 `udp` 候选（`host`/`srflx`/`prflx`/`relay`）与 `relay` 候选；避免向对端不可达私网/TUN 虚拟网卡（如移动端 VPN TUN）随机高位端口主动发起 TCP 连接触发 EDR 端口扫描告警，且对未升级旧端完全兼容。
- **DataChannel 封装**：非有序不可靠二进制通道（label `agent-net-v1`，`{ ordered: false, maxRetransmits: 0 }`），避免在可靠 UDP 协议栈上叠加 SCTP 队头阻塞。首字节区分类型：`0x00` Agent-Net Noise 数据报、`0x01` 探活 ping（8 字节 nonce）、`0x02` pong、`0x03` 选路通告（`0 | 1`）。

## 选路、降级与兼容

- **旧端降级**：旧版 Desktop / Mobile / Node Host 在控制流 `onControl` 中忽略未知键 `rtc`，且永远不会收到 `rtcSignal`，继续走既有 Relay / UDP 路径，零不兼容变更。
- **RTT 择优与无感回退**：发起端在 DataChannel 打开后先经 `0x01`/`0x02` 测得实际往返，仅在 `rtcRttMs <= relayRttMs + 15ms`（或无基准）时切入 WebRTC；若 WebRTC 反而慢于原 Relay（如国内双端对称 NAT 绕行海外 TURN），立即关闭 TURN 并保持原 Relay。运行中断链或保活超时在 1 ms 内切回 Relay，不断会话。
- **连续失败退避**：发起端按对端设备重试，前五次协商失败等待 5 / 10 / 20 / 40 / 60 秒，之后按 2 / 4 / 8 / 15 分钟上限并加随机抖动。运行环境不可用（如进入后台或容量不足）单独按短退避计数。控制流被替换时继承未到期的等待时间。明确换网、发现非空本机地址集变化或用户切到「直连」可提前协商；暂时读不到地址时仍用上一次非空地址集判断换网，候选列表按本次读取结果刷新。同网回前台或中转重连只刷新传输。退避期间业务继续使用当前传输。WebRTC 接通但慢于中转仍按原有 60 秒冷却。
- **自建中转策略与兼容**：用户选择「只用我的中继」（自建中转模式）时，Desktop 不安装第三方 WebRTC/TURN 响应端，确保流量绝不经过第三方 STUN/TURN；官方网络下 TURN 激活时控制流以 `{"relayVia":"webrtc"}` 上报，旧端忽略未知枚举值，`packages/agent-net-relay` 与 `packages/device-link-relay` 透传无感知。

## 实现与回归

- 协议与状态机：`packages/agent-net/src/webrtcOverlay.ts`、`webrtcDomRuntime.ts`、`webrtcBridge.ts`
- 传输接入：`packages/agent-net/src/{nativeTransport,transport,socket,worker,workerSocket}.ts`
- Desktop 隔离进程承载：`apps/desktop/src/{shared/directLink,preload/desktopCapturePreload,capture-renderer/directLinkHost,main/device-link/directLink,main/device-link/agentNetRuntime}.ts`
- 回归测试：`packages/agent-net/src/__tests__/webrtcOverlay.test.ts`、`apps/desktop/src/main/device-link/__tests__/directLink.test.ts`
