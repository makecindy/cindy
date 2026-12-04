# Cindy Remote Daemon（独立远程连接与原生远程桌面守护进程）

本文记录 **方案 B（长期独立架构）** 的设计与实现边界：将 **远程连接（Device Link / Agent-Net 边缘入口）** 与 **远程桌面（原生采集、原生 WebRTC H.264 媒体引擎、原生输入注入、隐私屏与离开保护）** 从 Cindy Electron 主进程彻底拆离为独立常驻守护进程 `@cindy/remote-daemon` + 原生 Rust 媒体引擎 `cindy-remote-media`。

## 目标

1. **升级 Cindy 不断远程桌面**：当用户在远程桌面中点击升级 Cindy 主程序（Desktop 或 `cindy-host`）时，主程序退出、替换安装包与重启全程不中断远程连接与远程桌面画面/键鼠操作。
2. **远程桌面仅在无人连接时升级**：远程守护进程拥有独立的版本化安装目录（`versions/<version>/` + `current` / `previous` 指针）；新版只会先校验暂存，绝不覆盖正在运行的版本，只有当所有远程桌面会话断开、离开断线重连宽限期且没有隐私屏/活跃文件传输占用时，才原子切版本重启；启动失败自动回滚到 `previous`。
3. **零 Electron 依赖**：媒体编码、WebRTC（ICE/Trickle ICE/STUN/TURN/DTLS/SRTP/H.264 RTP/SCTP `input-v1` DataChannel）由独立 Rust 原生二进制 `cindy-remote-media` 承担；控制面复用既有的无 Electron 状态机 `RemoteDesktopController`、`@cindy/device-link` 与 `@cindy/agent-net`。
4. **跨端兼容与自建中转无感**：不修改 `device-link` 既有 wire protocol 或中转信封，`device-link:remote-desktop:v1` 与 `input-v1` DataChannel 与现有 Desktop Viewer、iOS/Android Mobile Viewer 及自建中转 `packages/device-link-relay` 100% 互通。

## 当前验收边界

生产 CLI 已能启动独立网络边缘，三端已接入原生采集和输入。独立模式仍默认关闭；以下区分已实现能力、接管验收与正式发版边界。

- **生产网络边缘（方案 B-精简）**：CLI `start` 已挂载 `RemoteDaemonEdgeManager`，不接收账号 `refreshToken`。Agent-Net V2 与自建中转使用可撤销设备凭据；旧官方 V1 只用内存里的短效访问令牌。Desktop 与 `cindy-host` 已接入独占移交，测试覆盖主程序断开时守护进程继续响应远桌心跳。
- **加密策略随接管保留**：Desktop 的官方和自建中转使用同一个「仅使用加密连接」判定。要求加密时，有效 Agent-Net 身份只下发加密配置；缺失或过期时撤销已有守护进程连接，不退到旧版中转。配置下发前重验账号与中转选择；不改变中转协议。Host 的现有官方中转策略不变。
- **双通道兼容（Agent-Net + 旧版中转）**：允许旧版兼容（`fallbackToRelayWs !== false`）时，`DeviceLinkEdge` 复用 `@cindy/device-link` 的 `RoutedDeviceLinkClient`，并行维护 Agent-Net 主连接与旧版 WebSocket 兼容连接：未接入 Agent-Net 的对端经兼容通道正常建链、调用与收推，已声明 `agent-net-node-v2` 的对端在旧版通道上被拒绝执行业务调用（`Encrypted transport required`）。仅加密策略下不打开旧版 WebSocket 连接。
- **自建中转回退认证**：允许旧版回退时，只有具备设备签名身份的自建 WebSocket 回退才会启动，并沿用设备证书验签。Agent-Net 连线不使用这套帧签名；回退签名身份与凭据不随 Agent-Net 配置落盘。
- **接管双向路由与能力协商**：同一设备只能有一个连接所有者；守护进程接管边缘连接后，Desktop 的出站控制（`openRemoteLink` / `remoteInvoke` / `remoteSubscribe` / `remoteUnsubscribe` / `closeRemoteLink`）与对端 `presence` / `push` / `link-close` 经本地认证桥双向透传；Desktop 与 `cindy-host` 的被控订阅通过共享 `dispatch` 的守护进程入站桥绑定 `(connectionEpoch, linkGeneration)` 代次并带守卫发送推送，过期、断链、撤销或所有者移交后旧请求与旧推送均被拦截。守护进程 `link-accept` 的 `capabilities` 按当前已附着上游在 `hello` 中声明的实际能力动态协商；上游非升级断连或切换为能力更窄的上游时，守护进程以 `transport-timeout` 重置受影响的非远桌入站链路以重新协商，同时不打断活跃远程桌面租约。
- **上游替换不交还连接**：守护进程替换 Desktop／Host 本地桥时保留自己的网络连接；被替换的应用清掉旧桥和连接状态，内嵌连接继续停止，不主动抢回桥。正常关闭仍走原有退出或重连路径。
- **跨账号分享不在接管范围**：独立模式接管的是同账号 Device Link 与远程桌面。Desktop 的共享任务、供应商分享与 SSH 远程访问运行时仍依赖它自己登记在 RoutedDeviceLinkClient 上的跨账号连接（官方中转 / 按资源固定的网络），这些连接与运行时会在交接时随内嵌链路停止；本阶段不把跨账号连接、分享资源注册与凭据迁入守护进程，也不在守护进程边缘重建这套分享运行时。开启 CINDY_REMOTE_DAEMON_MODE=1 期间这些跨账号能力不可用，关闭该开关回到原有内嵌路径即可恢复；同账号的远程控制/远程桌面、业务 RPC、presence 与推送不受影响。
- **Host 重附**：守护进程正常关闭时，Host 与 Desktop 共用有限的本机桥连接等待。Host 等待新实例期间不恢复内嵌连接；重附后发送当时的完整授权和新生成的边缘配置。等待用尽才回到原有内嵌模式。被替换、退出或账号边界变更不继承这次重附。
- **共享 Desktop 授权**：当前桥接实例复用现有 5 秒设置检查，读取同一用户目录内的远控开关、远桌开关和撤销名单；设置变化才经现有桥同步，关闭或撤销由守护进程执行。当前实例本地修改后也走同一入口；重新附着时重新同步完整授权。待命实例不发桥消息，不新增网络端点或轮询定时器。
- **视频恢复**：macOS 复用随包 ScreenCaptureKit 助手，截图回退只取已授权租约选中的显示器，沿用录屏许可和 180 KB 单帧上限，不落盘。Linux 采集子进程重建只使该子进程的旧帧失效，不结束当前租约的视频循环；同租约遇到无帧时沿用现有定时器低频续读，租约替换或停止才取消循环。
- **媒体中转**：新建协商时，经已认证的本机桥请当前 Desktop／Host 为当前租约对端取短效 ICE 配置，再按 offer 指定的区域选择。账号令牌不跨桥，ICE 配置不落盘；无上游、配置过期或区域不匹配时使用 STUN，已建立的媒体不会因此重协商。当前原生 ICE 库仅支持经 UDP 到 TURN 服务器；仅允许 TCP／TLS 出站的网络仍不保证独立模式视频可用。
- **媒体与授权租约分离**：媒体停止只清理对应采集；只要控制器仍持有桌面租约，本机桥的欢迎消息及状态就继续提供真实租约标识，用户仍能按当前租约断开。已经结束或替换的租约不能停止新会话。
- **媒体启动与撤销**：控制器是桌面租约的唯一来源；守护进程只接受当前租约的一次在办媒体协商。在发原生请求及收到应答时复核租约和本次协商所属的媒体；断开、撤销、接管或原生媒体停止后，迟到的应答不得启动采集，也不能停止后来接管的采集。
- **原生媒体终止**：原生媒体进程按媒体会话身份处理连接失败、断线超时和采集失败。当前会话复用停止命令的清理路径，先取消采集任务和关闭采集助手，再通知守护进程；迟到的故障不触碰替代会话。桌面租约仍由控制器结束。
- **边缘回包**：分别处理执行结果和投递失败。结果因超限被拒绝时，用同一请求号返回一次小型错误，不重执调用；断链或背压时不再发送错误回包。共享客户端接纳的可靠结果仍由共享传输处理；未接纳的结果不跨链重投，也不会让帧处理异常退出进程。
- **独立模式音频**：没有远程声音采集；即使控制端请求声音，WebRTC 也将该音轨协商为不启用，视频和输入继续工作。不改变内嵌模式的声音能力。
- **本机知情与断开**：Desktop 连上桥时从欢迎消息读取当前会话，后续以守护进程推送为准；会话结束或桥断开时不再展示该会话提示。独立模式复用既有浮层显示观看／控制，但只作提示：独立输入助手不经过 Desktop 原有的浮层输入隔离，不能借这层开放断开确认或设备撤销。在本机设置页复用既有状态读取显示会话和断开按钮，不新增轮询。停止 IPC 只向认证回环桥提交观察到的租约，守护进程只停止仍匹配的会话，并阻止其自动恢复；不会停止已替换的会话或撤销设备。旧守护进程不认识该端点时，不回退到无条件停止。
- **冷启动授权**：环境变量或凭据存储只提供连接身份，不能授予远程权限。守护进程冷启动默认拒绝，须先从已认证的本地桥收到两个开关和撤销列表的完整快照，再接纳边缘配置；单独同步某个开关不能开放连接。同一守护进程在 Desktop／Host 升级断桥时保留已接纳的授权，既有会话继续受原租约和撤销限制。
- **官方 Agent-Net 证书续期**：已登录并附着的 Desktop／Host 在现有账号刷新时为原设备身份续证，经已认证的本机桥发送新证书；不把刷新令牌交给守护进程。守护进程只在身份、中转和回退方式不变时原位换签，后续重拨使用新证书；已建立的直连无需重建。没有已认证上游时，守护进程不能自行续证。
- **重启待验收（本 PR 明确边界）**：常规桥接下发的 Agent-Net／自建中转凭据尚未接入生产 CLI 的受保护存储；主程序不在时，守护进程独立重启或自升级不会冷启动自动上线（Cindy Desktop／Host 自身升级期间守护进程保持常驻，不中断远桌）。跨平台无弹窗系统钥匙串与冷启动授权持久化留待封闭签名运行时阶段实施；`RevocableEdgeCredentialStore` 抽象与测试已就绪，V1 令牌永不落盘。
- **三端真实桌面采集与输入**：
  - **macOS**：`cindy-macos-h264-capture`（ScreenCaptureKit + VideoToolbox 硬件 H.264、静止帧跳编、独立光标缓存、解锁延迟）+ `cindy-macos-desktop-input`（逻辑屏幕点坐标）。
  - **Windows**：`cindy-remote-media.exe` 内置 PerMonitorV2 `EnumDisplayMonitors` 物理显示器边界探测（支持负原点多屏）、GDI 实时抓帧 + 静止帧哈希跳过 + 光标合成 PNG 缓存 + OpenH264 WebRTC 推流与 `--snapshot` 快照，配合 `cindy-windows-desktop-input.exe`（物理虚拟屏坐标）。
  - **Linux**：支持 X11（`xrandr` 多屏/无头 Xvfb 回退 + `cindy-linux-desktop-capture`）、GNOME Wayland（`cindy-linux-gnome-capture` PipeWire）与 Hyprland（`hyprctl` 旋转/缩放逻辑坐标 + `cindy-linux-desktop-capture`），通过外部帧泵送接入 `cindy-remote-media`（静止帧去重、独立光标更新、`viewerHidden` 暂停/恢复关键帧），配合 `cindy-linux-desktop-input` 归一化 `[0, 1]` 坐标。
- **剩余正式发行边界（本 PR 明确边界）**：macOS 内测包包含输入助手，但其 `DesktopNativeCaller.swift` 调用者校验不信任当前守护进程（外部 Node），因此生产 CLI `start` 在本默认关闭的 opt-in PR 中刻意不注入 `NativeRemoteCredentialProvider`。独立键鼠控制与跨平台自动解锁均待封闭签名运行时（SEA／签名内嵌运行时）与公证后随正式发版启用，不提前放宽受信任调用方或持久化长期账号凭据。

## 目标架构拓扑

```text
[ 手机 / 另一台电脑 Cindy Viewer ]
               │
    Device Link / Agent-Net / WebRTC (H.264 + input-v1)
               │
┌──────────────▼─────────────────────────────────────────────┐
│  Cindy Remote Daemon (@cindy/remote-daemon)                │
│  安装于主 Cindy 目录之外的独立版本化目录                     │
│  • RemoteDaemonEdge：单设备唯一外部连接入口（Relay/直连）    │
│  • RemoteDesktopController：复用既有租约/心跳/抢占/保护逻辑  │
│  • cindy-remote-media (Rust)：原生 WebRTC + H.264 + DC     │
│  • 平台原生采集/输入/隐私屏适配                              │
│    - macOS: ScreenCaptureKit + VideoToolbox H.264 + Swift  │
│    - Windows: PerMonitorV2 GDI capture (in media) + input  │
│    - Linux: X11/Wayland/GNOME capture + linux-input        │
│    - 通用软编保底: OpenH264（无 GPU 云桌面/Xvfb 可用）      │
│  • RemoteDaemonUpgradeController：空闲延迟升级与自动回滚    │
└────────┬────────────────────────────────┬──────────────────┘
         │ 本地认证 IPC（Loopback / UDS）  │ 协议版本协商 v1
         ▼                                ▼
[ Cindy Desktop (Electron) ]       [ cindy-host (Node 后台) ]
• UI / 本地任务 / 插件 / 快捷键     • 常驻 Agent / 会话 / DB
• 随时独立升级重启                  • 随时独立升级重启
• 退出时仅断开本地桥，不断远桌      • 自动挂载远程桌面能力
```

## 独立安装目录与升级状态机

安装根目录位于主 Cindy 安装包之外（确保 macOS `updateScriptMacOS.ts`、Windows `cindy-updater`、Linux `.deb` 升级绝不会清场或锁定守护进程）：

- macOS：`~/Library/Application Support/<CindyBrand>/remote-daemon/`
- Windows：`%LOCALAPPDATA%\<CindyBrand>\remote-daemon\`
- Linux：`${XDG_DATA_HOME:-~/.local/share}/<cindy-brand>/remote-daemon/`

目录布局：

```text
remote-daemon/
  versions/
    <version>/              # 不可变版本目录（daemon + cindy-remote-media + 原生 helper + manifest.json）
  current -> versions/<v>   # 原子切换的活动版本指针（POSIX 软链 / Windows pointer + junction）
  previous -> versions/<p>  # 上一个已健康启动的版本，用于失败回滚
  state/
    supervisor.mjs          # 独立于活动版本的启动入口，由系统服务或 Desktop 分离启动
    daemon-endpoint.json    # 回环地址/UDS、instanceId、version、protocolVersion、pid
    daemon-api-token        # 0600 本地桥接鉴权令牌
    upgrade-state.json      # 暂存版本、SHA-256、阻塞原因、尝试次数、健康提交标记
```

### 升级阻断条件（Fail-Closed）

以下任一条件成立或任一探针抛出异常时，守护进程保持 `staged-waiting-idle`，绝不重启：

1. `activeRemoteDesktopSessions > 0`：当前有活跃远程桌面租约。
2. `withinDisconnectGracePeriod`：最后一个远程桌面断开后未满静默宽限期（默认 60 秒，避免网络抖动或手机回前台重连时被踢断）。
3. `activeMediaOrFileTransfers > 0`：存在活跃直连/文件传输。
4. `awayPrivacyCoverActive`：本机离开隐私屏处于激活状态（防止退出导致锁屏或暴露桌面）。
5. `inFlightCriticalRemoteOps > 0`：存在在途远程解锁等关键操作。

### 启动健康确认与自动回滚

- 系统服务和 Desktop 分离启动都先运行版本目录外的 `state/supervisor.mjs`。空闲升级时只退出当前子进程，启动入口读出新版本并接着启动，不依赖系统把正常退出当成崩溃。
- 正式启动须等媒体引擎发出就绪消息，并确认本地桥已监听，才标记版本健康。启动入口在加载新版本代码前计数；即使新版本在导入阶段崩溃，两次未就绪后也从 `previous` 恢复。
- 守护进程正常关闭本地桥后，仍在运行的 Desktop 会在有限时间内重新发现并连接守护进程，发送当时的远控开关、远程桌面开关和撤销列表；回滚恢复旧版时不会在重连后立即再次暂存失败版本。

## 原生媒体引擎协议（`cindy-remote-media`）

`cindy-remote-media` 是纯 Rust 实现的独立可执行文件（零 Electron 依赖），通过 stdin/stdout NDJSON 控制信道与守护进程交互（视频原始帧/H.264 码流可通过独立二进制流或管道输入，不经过 JSON base64 反复编码）：

- **WebRTC 栈**：`webrtc`（纯 Rust `crypto-ring` + `runtime-tokio`，零 OpenSSL / CMake 依赖），支持 BUNDLE（`max-bundle`）、Trickle ICE、全量 SDP 回退、STUN/TURN、H.264 RTP（FU-A/STAP-A 自动分片）、RTCP PLI/FIR 关键帧请求、以及有序 SCTP DataChannel `input-v1`。
- **视频输入模式**：
  1. **原生 H.264 直通（零重编码）**：macOS `macos-capture.m` 的 `h264` 模式直接通过 `ScreenCaptureKit` → `VideoToolbox`（`VTCompressionSession`）硬件编码输出 Annex-B H.264 帧流，直接写入 WebRTC RTP 发送器；同时兼容插件 `liveScreen` 的 H.264 流。
  2. **跨平台内建 H.264 编码（OpenH264）**：接受 JPEG 或原始 RGBA/I420 帧（用于无硬件编码器的 Linux 云桌面 Xvfb、Windows/Linux 通用捕获回退），实时编码为 Constrained Baseline H.264 Annex-B 发送给浏览器/移动端解码器。
  3. **内建合成测试源（Synthetic Test Source）**：用于 CI 和本机端到端验收，驱动真实 Chromium 运行 Cindy 生产 `viewerRuntime.js` 验证真实 WebRTC 建链、H.264 解码渲染与 `input-v1` 双向通信。

## Desktop 内测包集成

在目标平台执行 `pnpm --filter @cindy/remote-daemon package:release`，生成版本目录和相邻的 SHA-256 清单。正常构建会编译并打包平台所需的原生组件；缺少必需组件时不生成可分发包。macOS 内测包包含输入助手，但现有守护进程身份不满足原生调用者校验，打包不代表已支持独立模式下的键鼠控制或自动解锁。

构建 Desktop 内测包时，可将 `CINDY_REMOTE_DAEMON_RELEASE_DIR` 指向该版本目录。Forge 校验版本、目标平台和架构，再验证复制后的 SHA-256，将完整资源和清单一并打包。未设置时不内置守护进程，不影响普通 Desktop 构建或运行。内置资源不是运行授权；启动仍需显式开启独立模式，且正式签名、公证和发布流水线不在此内测路径内。

## 控制端（Viewer）升级恢复

开启独立模式后，若用户升级**本机（控制端）**Cindy Desktop 时正在看远程桌面，主进程在重启前保存不含密码或凭证的恢复提示，有效期 5 分钟。新版本等主窗口和 Device Link 都就绪后只读一次提示，仅为同登录区域、同账号恢复一个查看器窗口，沿用正常的远程桌面授权和连接路径。如果读取期间切换账号、退出登录或链路不再可用，不会打开旧窗口；不轮询、不重启共享链路，也不影响其他对端。

## 安全与平台边界

- **本地桥接安全**：仅监听 loopback（`127.0.0.1` / `::1`），拒绝携带浏览器 `Origin` 或非 loopback `Host` 的请求，所有受保护接口强制校验 `Authorization: Bearer <token>`（常量时间字节比较）与 `x-cindy-daemon-instance`，转发至上游主应用的 RPC 严格受 `REMOTE_INVOKE_ALLOWLIST` 约束；未鉴权 `/health` 不暴露 `instanceId` 或会话状态。
- **凭证边界**：不将账号 refresh token 或用户凭证明文写入仓库或日志；沿用既有 `safeStorage` / Host 凭证模型。
- **macOS TCC 权限与签名**：正式发行计划将录屏与辅助功能权限绑定到独立签名组件身份。当前 `macos-input` 仍按既有内核 audit token 校验调用方，未放行独立守护进程；独立授权和升级不重授须在正式签名包上验收。
- **自建中转兼容**：完全复用 `packages/device-link` 既有信封与 `device-link:remote-desktop:v1` 业务载荷，不新增中转消息类型；`packages/device-link-relay` 透明转发，无需修改或升级已部署自建中转。


## 七、与近期远桌优化线（#15013 / #15021 / #15027 / #15049 / #15068）的对齐契约

1. **自动解锁（`op: "credential"` + `authenticationSession`）与 macOS 独立签名信任边界**
   - `RemoteDesktopService` 直接接收 `RemoteCredentialProvider`（零 Electron 依赖的 `NativeRemoteCredentialProvider`），将 `authenticationSession(peer)` 注入 `RemoteDesktopController`，并拦截处理 `op: "credential"` 的 `status` / `prepare` / `open` / `message` 握手。未配置 provider 时 fail-closed 返回 `CREDENTIAL_UNAVAILABLE`。
   - 活跃或进行中的认证会话同时纳入 `RemoteDaemonUpgradeController` 的 `hasInFlightCriticalRemoteOps` 忙探针，禁止守护进程在自动解锁过程中自升级重启。
   - **macOS 签名边界**：生产 `DesktopNativeCaller.swift` 授权白名单只在守护进程本身成为封闭签名可执行体（如 Node SEA / 签名内嵌运行时，禁用 `NODE_OPTIONS` 与外部未封存 JS 加载，不 `execvp` 外部 `node`）后随正式发版流程一起启用；当前阶段不提前放开生产 `DesktopNativeCaller.swift` 白名单。绝不在 Node/JS 侧持久化密码或长期凭据。
2. **`@cindy/agent-net` 局域网直连边缘接入**
   - `DeviceLinkEdge` 原生支持 `agentNet` 配置（`AgentNetSocket` / `AgentNetWorkerSocket`），直接复用 `@cindy/agent-net` 局域网直连、UDP 打洞与 `#15013` + `#15049` 的直连路径复核逻辑（包括首次自动解锁前的局域网直连信令）；当 Agent-Net 不可用或使用自建中转时平滑回退到 WebSocket 中转。
3. **macOS `cindy-macos-h264-capture.m` 对齐 `#15027`**
   - **静止帧跳过编码**：过滤 `SCFrameStatusIdle` / `Blank` / `Suspended` 及空 `SCStreamFrameInfoDirtyRects`，静止画面零 `VTCompressionSessionEncodeFrame` 调用。
   - **解锁缓冲与 `code=5` 有限重试**：支持 `--post-unlock-delay-ms 750`（刚完成自动解锁后由 `RemoteDesktopService` 自动注入），以及 `SCShareableContent` 4 次退避重试 + `SCStream` 最多 3 次重建退避。
   - **独立光标缓存与推送**：启用 `--cursor-overlay` 时使用 `CindyCursorImageCache` 缓存光标 PNG + 热点与 CSS shape，仅在变化时以 stdout 二进制帧 `kFlagCursorJson (0x02)` 推送给 `cindy-remote-media` 更新 `latest_cursor`。
   - **`viewer-hidden` 上游暂停**：`peer.rs` 在隐藏时向子进程 stdin 发送 `'p'` 暂停抓帧与光标轮询，回前台发送 `'r'` 恢复并立即强制产出 SPS/PPS + IDR 关键帧；RTCP PLI/FIR 同时转发 `'k'`。
4. **Windows / Linux 对齐 `#15068` 静止帧、光标复用与原生输入**
   - Windows 由 `cindy-remote-media.exe` 内置 `windows_capture.rs` 直接完成 PerMonitorV2 物理显示器枚举（`--list-displays`）、实时 GDI 抓帧与 FNV-1a 静止帧检测、光标 PNG 缓存与独立光标推送、以及 `--snapshot` 单帧回退；`defaultAdapter.ts` 通过 `windowsPlatform.ts` 与 `NativeInputBridge`（物理虚拟屏坐标）对接 `cindy-windows-desktop-input.exe`。
   - Linux 由 `linuxPlatform.ts` 识别 X11 / GNOME Wayland / Hyprland 会话、解析真实多屏边界（含 Xvfb `Screen 0` 与 Hyprland 旋转/缩放），通过 `LinuxCaptureSession` 驱动 `cindy-linux-desktop-capture` / `cindy-linux-gnome-capture` 向 `cindy-remote-media` 推送视频帧（SHA-256 静止帧跳过 + 独立光标更新 + `viewerHidden` 暂停/恢复关键帧），并由 `NativeInputBridge` 按 `--x11`/`--gnome`/Hyprland 契约发送归一化 `[0, 1]` 坐标。
   - 缺少原生二进制或显示器边界无效时严格 fail-closed（`DESKTOP_VIDEO_UNAVAILABLE` / `DESKTOP_INPUT_UNAVAILABLE`），不通告占位显示器。
5. **零空闲 1 秒常驻轮询（对齐 `#15021`）**
   - `RemoteDesktopService` 仅在存在活跃远桌会话或离席隐私遮罩时启动 1 秒 `controller.tick()`；0 会话时立刻 `clearInterval`，与 `NativeRemoteCredentialProvider` 的按需状态轮询共同保证空闲 CPU 零唤醒。
