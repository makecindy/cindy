# Cindy Remote Daemon（独立远程连接与原生远程桌面守护进程）

本文记录 **方案 B（长期独立架构）** 的设计与实现边界：将 **远程连接（Device Link / Agent-Net 边缘入口）** 与 **远程桌面（原生采集、原生 WebRTC H.264 媒体引擎、原生输入注入、隐私屏与离开保护）** 从 Cindy Electron 主进程彻底拆离为独立常驻守护进程 `@cindy/remote-daemon` + 原生 Rust 媒体引擎 `cindy-remote-media`。

## 目标

1. **升级 Cindy 不断远程桌面**：当用户在远程桌面中点击升级 Cindy 主程序（Desktop 或 `cindy-host`）时，主程序退出、替换安装包与重启全程不中断远程连接与远程桌面画面/键鼠操作。
2. **远程桌面仅在无人连接时升级**：远程守护进程拥有独立的版本化安装目录（`versions/<version>/` + `current` / `previous` 指针）；新版只会先校验暂存，绝不覆盖正在运行的版本，只有当所有远程桌面会话断开、离开断线重连宽限期且没有隐私屏/活跃文件传输占用时，才原子切版本重启；启动失败自动回滚到 `previous`。
3. **零 Electron 依赖**：媒体编码、WebRTC（ICE/Trickle ICE/STUN/TURN/DTLS/SRTP/H.264 RTP/SCTP `input-v1` DataChannel）由独立 Rust 原生二进制 `cindy-remote-media` 承担；控制面复用既有的无 Electron 状态机 `RemoteDesktopController`、`@cindy/device-link` 与 `@cindy/agent-net`。
4. **跨端兼容与自建中转无感**：不修改 `device-link` 既有 wire protocol 或中转信封，`device-link:remote-desktop:v1` 与 `input-v1` DataChannel 与现有 Desktop Viewer、iOS/Android Mobile Viewer 及自建中转 `packages/device-link-relay` 100% 互通。

## 架构拓扑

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
│    - Windows: DXGI SYSTEM broker + windows-input           │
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

- 切换 `current` 并重启后，新版本在启动自检通过（本地 IPC 就绪 + `cindy-remote-media --version` 探测通过）后调用 `commitRunningVersion()` 写回健康标记。
- 若连续启动失败（默认阈值 `maxApplyAttempts = 2`），守护进程管理器自动将 `current` 回滚到 `previous` 并恢复旧版本。

## 原生媒体引擎协议（`cindy-remote-media`）

`cindy-remote-media` 是纯 Rust 实现的独立可执行文件（零 Electron 依赖），通过 stdin/stdout NDJSON 控制信道与守护进程交互（视频原始帧/H.264 码流可通过独立二进制流或管道输入，不经过 JSON base64 反复编码）：

- **WebRTC 栈**：`webrtc`（纯 Rust `crypto-ring` + `runtime-tokio`，零 OpenSSL / CMake 依赖），支持 BUNDLE（`max-bundle`）、Trickle ICE、全量 SDP 回退、STUN/TURN、H.264 RTP（FU-A/STAP-A 自动分片）、RTCP PLI/FIR 关键帧请求、以及有序 SCTP DataChannel `input-v1`。
- **视频输入模式**：
  1. **原生 H.264 直通（零重编码）**：macOS `macos-capture.m` 的 `h264` 模式直接通过 `ScreenCaptureKit` → `VideoToolbox`（`VTCompressionSession`）硬件编码输出 Annex-B H.264 帧流，直接写入 WebRTC RTP 发送器；同时兼容插件 `liveScreen` 的 H.264 流。
  2. **跨平台内建 H.264 编码（OpenH264）**：接受 JPEG 或原始 RGBA/I420 帧（用于无硬件编码器的 Linux 云桌面 Xvfb、Windows/Linux 通用捕获回退），实时编码为 Constrained Baseline H.264 Annex-B 发送给浏览器/移动端解码器。
  3. **内建合成测试源（Synthetic Test Source）**：用于 CI 和本机端到端验收，驱动真实 Chromium 运行 Cindy 生产 `viewerRuntime.js` 验证真实 WebRTC 建链、H.264 解码渲染与 `input-v1` 双向通信。

## 控制端（Viewer）升级恢复

当用户升级**本机（控制端）**Cindy Desktop 时，若当前存在打开中的远程桌面查看器窗口，主进程在重启前将非敏感恢复提示（`deviceId`、`deviceName`、`displayId`、`savedAt`，5 分钟过期，不含密码或凭证）落盘至当前账号作用域的临时状态文件；新版本启动并连回 Device Link 后自动恢复打开对应远程桌面窗口。

## 安全与平台边界

- **本地桥接安全**：仅监听 loopback（`127.0.0.1` / `::1`），拒绝携带浏览器 `Origin` 或非 loopback `Host` 的请求，所有受保护接口强制校验 `Authorization: Bearer <token>`（常量时间字节比较）与 `x-cindy-daemon-instance`，转发至上游主应用的 RPC 严格受 `REMOTE_INVOKE_ALLOWLIST` 约束；未鉴权 `/health` 不暴露 `instanceId` 或会话状态。
- **凭证边界**：不将账号 refresh token 或用户凭证明文写入仓库或日志；沿用既有 `safeStorage` / Host 凭证模型。
- **macOS TCC 权限与签名**：独立部署为独立签名组件（如 `CindyRemote.app` / LaunchAgent）后，录屏与辅助功能权限绑定于该独立组件身份，首次切换时需授权一次，此后主 Cindy 与远程守护进程各自升级均不再触发重授；`macos-input` 内核 audit token 校验同时支持主 Cindy 与签名远程守护进程。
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
4. **Windows / Linux 对齐 `#15068` 静止帧与光标复用**
   - `defaultAdapter.ts` 提供 `resolveNativePlatformCaptureBinary` 与 `StaticFrameCache`，对接 `windows-host`（Windows）与 `linux-capture`（Linux）的 `{ same: true }` 静态画面与光标复用契约，避免静止帧重复编解码。
5. **零空闲 1 秒常驻轮询（对齐 `#15021`）**
   - `RemoteDesktopService` 仅在存在活跃远桌会话或离席隐私遮罩时启动 1 秒 `controller.tick()`；0 会话时立刻 `clearInterval`，与 `NativeRemoteCredentialProvider` 的按需状态轮询共同保证空闲 CPU 零唤醒。
