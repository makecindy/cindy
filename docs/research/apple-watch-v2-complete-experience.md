# Cindy Apple Watch 完整体验（V2）：对标 Claude Apple Watch + Cindy 任务闭环

2026-12-02。本文记录在 V1 实时双向语音对话（PR #14662 / [apple-watch-voice-first-version.md](apple-watch-voice-first-version.md)）基础上，补齐 Apple Watch V2 完整产品体验的架构设计、协议演进、脱离 iPhone 独立直连边界与服务端增量评估、表盘 Complication 与 TestFlight 打包路径，以及本地自动化验证与真机待验收清单。

## 1. 对标 Claude Apple Watch 与 Cindy 能力矩阵

| 能力维度 | Claude Apple Watch | Cindy Apple Watch V2 | 实现位置 |
| --- | --- | --- | --- |
| **首页新会话 & 最近会话** | New session + Recent sessions + 状态查看 | **新会话**（`maker:create-session`）+ **最近会话 / 活跃任务列表**（按「待审批 → 运行中 → 未读 → 最近更新」排序，展示最新回复摘要与主机名）+ 点击查看详情、手表听写回复（`maker:input:enqueue`）或直接开启实时语音 | `WatchVoiceBridge.tsx`、`projections.ts`、`CindyWatchApp.swift`、`WatchVoiceController.swift` |
| **对话状态 & 打断后一键 Resume** | Listening / Thinking / Speaking / Paused + Resume | 清晰状态展示（`Listening` / `Thinking…` / `Preparing…` / `Speaking` / `Reconnecting…` / `Paused`）；来电/Siri/系统音频中断若 `shouldResume == false`，自动收尾旧流并进入 `paused`（`canResumeAfterInterruption = true`），表盘呈现一键 **Resume** 恢复对话 | `stateMachine.ts`、`CindyWatchVoiceSessionState.swift`、`WatchVoiceCallView` |
| **手表端权限审批卡片** | 无对应电脑 Agent 审批闭环 | **Cindy 核心优势**：实时弹窗 + 首页置顶横幅 + 通话内提醒，展示工具名、任务与电脑来源、操作命令预览与高风险警示；支持 **允许一次 / 始终允许 / 拒绝**；高风险指令严格隐藏并禁止 `always_allow`；双端去重防重复提交，与手机/桌面同步 | `projections.ts`、`WatchVoiceBridge.tsx`、`CindyWatchApprovalQueue`、`WatchApprovalSheetView` |
| **脱离 iPhone 独立可用（Wi-Fi / 蜂窝）** | 脱离 iPhone 可经 Wi-Fi/蜂窝继续对话 | 靠近 iPhone 时经 WatchConnectivity 自动同步短期受限凭证到 **Watch Keychain**（`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`），无需手表输密码；支持定期靠近刷新与登出/切号/撤权同步清除；iPhone 远离时自动切换 `standalone_direct` 直连官方 Device-Link WebSocket（`/api/device-link/ws`）完成会话列表、权限审批、语音设置与实时语音通话 | `CindyWatchVoiceStandalone.swift`、`WatchStandaloneRelayClient.swift`、`standaloneRelay.ts`、`WatchVoiceBridge.tsx` |
| **通话控制 & 轻量设置** | 静音、打断、结束、基础设置 | 静音、手动/声学打断、结束、**Digital Crown 音量调节**（带表盘音量指示条）；设置页复用桌面 `device-link:voice:call` `get-settings`/`set-settings` 支持切换 **模型 / 音色 / 语速（0.75x–1.5x）**、默认音频输出与连接/独立凭证状态查看 | `WatchVoiceAudioEngine.swift`、`CindyWatchApp.swift`、`WatchSettingsView` |
| **表盘入口 & 打包上架** | 表盘复杂功能一键唤起 | 新增 **`CindyWatchWidgets` WidgetKit Complication**（支持 `accessoryCircular` / `accessoryCorner` / `accessoryRectangular` / `accessoryInline`，一键 `cindywatch://talk` 或 `cindywatch://approvals` 深链）；`with-watch-voice.js` 同步装配 Watch App + Widget Extension + App Group Entitlements + EAS `appExtensions` | `CindyWatchComplication.swift`、`WatchComplicationStore.swift`、`with-watch-voice.js` |

## 2. V2 双传输架构（伴生模式 ↔ 独立直连自动切换）

```mermaid
flowchart LR
  subgraph Watch["Apple Watch (watchOS 10+)"]
    UI["SwiftUI (Home / Detail / Call / Approval / Settings)"]
    Widget["CindyWatchWidgets (Complication)"]
    Core["CindyWatchSessionCore + ApprovalQueue + AudioEngine"]
    KC["Watch Keychain (AfterFirstUnlockThisDeviceOnly)"]
    WCWatch["WCSession (Companion Mode)"]
    WSWatch["WatchStandaloneRelayClient (URLSessionWebSocketTask)"]
  end

  subgraph Phone["iPhone (Cindy Mobile)"]
    Bridge["WatchVoiceBridge + WatchVoiceAudioBridge"]
    Store["remoteSessionStore + MobileVoiceCallHost"]
    Auth["AuthContext (Short-lived Access Token)"]
  end

  subgraph Cloud["Cindy Official Device-Link Relay (/api/device-link/ws)"]
    Relay["Device-Link v1 Envelope Relay"]
  end

  subgraph Desktop["主力电脑 Cindy Desktop"]
    Dispatch["Device-Link Allowlist Dispatch (Sessions / Approvals / VoiceCall)"]
  end

  UI <--> Core
  Widget -.->|"cindywatch:// deep link"| UI
  Core <-->|"iPhone Nearby (phone_companion)"| WCWatch
  WCWatch <-->|"WCSession + CW ADPCM frames"| Bridge
  Bridge <--> Store
  Auth -->|"standalone_auth_sync / revoke (transferUserInfo)"| KC
  Core <-->|"iPhone Away + Valid Keychain (standalone_direct)"| WSWatch
  KC -->|"Bearer token"| WSWatch
  Store <--> Relay
  WSWatch <-->|"Device-Link v1 JSON over TLS WS"| Relay
  Relay <--> Dispatch
```

### 2.1 权限审批安全与去重不变量

1. **权威判定留在 iPhone / Desktop**：手表点击「始终允许（`always_allow`）」时，iPhone 侧先通过 `maker:get-pending-interactions` 核对目标 `requestId` 仍处于挂起态，并从主机返回的实时 `suggestions` 中筛选 `destination === 'session'` 构造 `permissionUpdates`；高风险命令（`permissionRiskSummary` 非空）既在手表 UI 隐藏「始终允许」，也在 Watch 状态机与 iPhone 桥两层强制降级/拒绝。
2. **防重复提交与多端同步**：手表侧 `CindyWatchApprovalQueue` 锁定 `submittingIds`，iPhone 侧 `inFlightApprovals` 按 `requestId` 互斥；若桌面或手机已抢先处理，返回 `already_resolved` 并静默移除手表卡片，不产生错误弹窗或二次提交。

### 2.2 独立模式凭证安全与服务端增量需求评估

**安全底线（遵循 `docs/dev-rules/credentials-and-local-storage.md`）：**
- 手表端**仅**通过 WatchConnectivity（`transferUserInfo` + 实时事件）从已登录且已配对的 iPhone 接收短期 `accessToken` 与中继元信息，写入 Watch Keychain（`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`，不入 iCloud 备份、不写 `UserDefaults` / App Group）。
- **绝不**同步长期账户 `refreshToken` 或模型供应商 API Key；**绝不**将官方 `Bearer` Token 转发给自建中转（当手机开启自建中转时，显式返回 `self_hosted_relay_unsupported` 并撤销手表独立凭证）。
- 手机登出或切换账号时，立即通过 `transferUserInfo`（即使手表暂时离线，下次靠近也会按 FIFO 送达）与实时事件下发 `standalone_auth_revoke`，清空 Watch Keychain 并断开独立连接。

**现状可复用能力 vs 服务端增量需求（如实评估，不跨仓擅改服务端）：**

| 层面 | 当前已可直接复用 | 建议服务端后续增量（用于长时段离机独立体验） |
| --- | --- | --- |
| **传输与业务协议** | 官方 Device-Link v1 WebSocket（`wss://<relay>/api/device-link/ws`）及桌面既有白名单通道（`local-db:sessions:list`、`local-db:messages:list`、`maker:create-session`、`maker:input:enqueue`、`maker:get-pending-interactions`、`maker:resolve-interaction`、`device-link:voice:call`）**全部直接复用，零新增线协议**。 | 无需修改桌面通道或自建中转转发逻辑。 |
| **独立设备身份（Device ID）** | 在已同步 `accessToken` 有效期内且 iPhone 处于离线/未连中继状态时，手表可直接连入 `/api/device-link/ws`。 | **增量 1：签发独立 Watch 设备凭据**（如 `POST /api/auth/watch-token`）：为配对 Watch 颁发独立 `deviceId`（`watch:<id>`）的短期 Token，避免当 iPhone 留在家中 Wi-Fi 在线、用户仅戴蜂窝 Watch 外出时与 iPhone 的 relay WS 槽位冲突，并支持在账号设备管理中单独撤销某块手表。 |
| **脱离 iPhone 超过 1 小时后的续期** | 靠近 iPhone 时自动检测 `expiresAtMs - now <= 15m` 并静默刷新 Watch Keychain。 | **增量 2：手表独立续期接口**（如 `POST /api/auth/watch-refresh`）：允许 Watch 使用受限范围的 Watch 设备凭据在 Wi-Fi/蜂窝下独立换取新短期 Token，无需每小时靠近 iPhone。 |
| **仅允许加密传输（Agent-Net Only）主机** | 桌面开启「仅加密连接（Agent-Net）」时会拒绝传统 Device-Link WS；Watch 独立端明确透出失败状态而不假死。 | **增量 3（远期）**：将 `packages/agent-net-core` Rust 库交叉编译为 `aarch64-apple-watchos` / `arm64_32` 静态库接入 watchOS。 |

## 3. 表盘 Complication & iOS/watchOS TestFlight 打包路径

### 3.1 Bundle ID、Entitlements 与 App Group 映射

在启用 `CINDY_MOBILE_WATCH=1` 时，`apps/mobile/plugins/with-watch-voice.js` 自动装配如下原生目标（未设置该开关时普通 iOS/Android 构建与 Android runtime fingerprint 零变化）：

| Target | Bundle Identifier | Product Type | Entitlements | 关键 Info.plist |
| --- | --- | --- | --- | --- |
| iOS Host App | `<iosBundleId>`（如 `com.xd.cindy` / `com.xd.cindycn`） | iOS App | `group.<iosBundleId>` | 既有配置 + `CindyWatchVoice` 原生模块 |
| `CindyWatch` | `<iosBundleId>.watchkitapp` | `watch2_app` | `group.<iosBundleId>` | `WKApplication=true`、`WKCompanionAppBundleIdentifier`、`WKBackgroundModes=[audio]`、`CFBundleURLSchemes=[cindywatch]`、`CindyAppGroupId`、`NSMicrophoneUsageDescription` |
| `CindyWatchWidgets` | `<iosBundleId>.watchkitapp.widgets` | `app_extension` | `group.<iosBundleId>` | `NSExtensionPointIdentifier=com.apple.widgetkit-extension`、`CindyAppGroupId`、`APPLICATION_EXTENSION_API_ONLY=YES` |

### 3.2 EAS Build / TestFlight 与本地 Xcode 打包步骤

1. **Apple Developer 后台准备**：
   - 注册 App ID：`<iosBundleId>.watchkitapp` 与 `<iosBundleId>.watchkitapp.widgets`，两者均勾选 **App Groups** 并绑定 `group.<iosBundleId>`。
   - 若使用 EAS 自动签名：`with-watch-voice.js` 已将两个 Target 写入 `extra.eas.build.experimental.ios.appExtensions`，执行 `CINDY_MOBILE_WATCH=1 eas build --profile testflight-global --platform ios` 时 EAS 会自动同步证书与描述文件。
   - 若使用本地 `xcodebuild` / `scripts/build-ios.mjs`：设置 `CINDY_MOBILE_WATCH=1` 后执行 `expo prebuild --platform ios`，在 Xcode 中核对 `CindyWatch` 与 `CindyWatchWidgets` 的 Signing Team 与 Provisioning Profile，以及主 App 的 `Embed Watch Content` 阶段包含 `CindyWatch.app`。
2. **冷更边界与旧包兼容**：
   - iOS `CindyWatchVoice` 新增可选原生方法 `transferUserInfo`（影响 iOS runtime fingerprint，Android 指纹完全不变）。
   - 新版 JS OTA 运行在旧版无 `CindyWatchVoice` 的 iOS 安装包上仍静默退化为 no-op；运行在 V1 安装包（有 `CindyWatchVoice` 但缺 `transferUserInfo`）时，JS 通过 `typeof watchNative.transferUserInfo === 'function'` 探测并回退至实时 `sendEvent`，零崩溃。

## 4. 已完成本地自动化验证 vs 真机/watchOS Runtime 待验收清单

### 4.1 本机已通过的自动化验证

- **SwiftPM 原生测试**（`swift test --package-path apps/mobile/modules/cindy-watch-voice`）：覆盖二进制音频帧、IMA-ADPCM golden 向量、VAD/打断、V2 状态机（`standaloneDirect` 切换、音频中断后转 `paused` 与一键 `requestResumeCall`、Digital Crown 音量钳位）、`CindyWatchApprovalQueue` 防重与高风险禁止 `alwaysAllow`、`CindyWatchStandaloneAuthManager` 同步/过期/刷新窗口/登出撤销、以及 `CindyWatchDeviceLinkWire` JSON 信封编解码。
- **watchOS & iOS 双 SDK 编译器类型检查**：
  - `watchsimulator27.0`（`arm64-apple-watchos10.0-simulator`）`swiftc -typecheck` 全量 8 个 `CindyWatch` App Swift 文件 0 错误。
  - `watchsimulator27.0`（`arm64-apple-watchos10.0-simulator`）`swiftc -typecheck` 全量 2 个 `CindyWatchWidgets` WidgetKit Complication Swift 文件 0 错误。
  - `iphonesimulator`（`arm64-apple-ios16.4-simulator`）`swiftc -typecheck` 共享核心 Swift 文件 0 错误。
- **TypeScript 单测与端到端闭环模拟**（`watchVoiceProtocolAndState.test.ts`、`watchVoiceBridge.test.tsx`、`nativeAppConfig.test.ts`）：
  - V2 协议编解码、审批高风险守卫、防重、音频中断转 `paused` 与一键 `Resume`、Digital Crown 音量控制。
  - 真实 `WatchVoiceBridge` + `MobileVoiceCallHost` + `remoteSessionStore` + `SimulatedAppleWatchVoiceClient` 闭环验证：会话列表同步、新建会话、打开详情与听写发消息、权限审批卡（允许一次 / 始终允许 / 拒绝 / 高风险降级 / 重复点击拦截 / 他端已处理同步）、语音模型/音色/语速设置同步、Watch Keychain 凭据同步与登出队列撤销、自建中转隔离不外发官方 Token。
  - 真实 `WatchStandaloneRelayClient` 对接模拟 Device-Link v1 WebSocket 中继端到端验证：iPhone 远离时自动直连拉取会话、完成权限审批与读取语音设置。
  - `with-watch-voice.js` 配置插件契约验证：`CindyWatch` + `CindyWatchWidgets` 双 Target、`Info.plist` URL scheme、App Group Entitlements、EAS `appExtensions` 注册，以及默认关闭时不污染普通构建与 Android 指纹。

### 4.2 ⚠️ watchOS Simulator Runtime & 实体 Apple Watch 真机待验收清单（当前环境未实测）

当前开发机安装有 Xcode `watchos27.0` / `watchsimulator27.0` SDK，但**未安装 watchOS Simulator Runtime、无配对实体 Apple Watch 真机、且未配置 `.watchkitapp` / `.watchkitapp.widgets` 签名描述文件**。合入或上线 TestFlight 前必须在带 watchOS Runtime 与真机的环境逐项验收：

1. **Xcode 装配与 TestFlight 签名验证**：`CINDY_MOBILE_WATCH=1 expo prebuild --platform ios` → Xcode Archive，确认 `CindyWatch.app` 与 `CindyWatchWidgets.appex` 正确嵌套签名并成功安装到配对的 iPhone + Apple Watch。
2. **watchOS Simulator Runtime UI 走查**：在 41mm / 45mm / 49mm Ultra 模拟器中目检首页（新会话 + 最近会话 + 置顶审批横幅）、会话详情与原生语音听写输入框、通话界面（状态药丸 + Digital Crown 旋转音量条 + 触感反馈）、审批弹窗（常规 vs 高风险隐藏 Always Allow）、设置页（模型/音色/语速切换）。
3. **WidgetKit Complication 表盘验收**：在 Modular / Infograph / Smart Stack 添加四种尺寸 Complication，核对未读审批数字更新与点击 `cindywatch://talk` / `cindywatch://approvals` 冷启动跳转。
4. **真机音频与打断恢复实测**：验证手表外放与 AirPods HFP 模式下的回声抑制与打断阈值、来电 / Siri / 闹钟中断结束后表盘展示「Interrupted · Tap Resume」及一键 Resume 恢复实时对话。
5. **脱离 iPhone 独立网络实测**：关闭配对 iPhone 蓝牙/带手表走离 iPhone 范围并接入 Wi-Fi / 蜂窝网络，验证 Watch Keychain 读取、直连官方 Device-Link WebSocket 拉取会话与审批权限、以及走回 iPhone 附近自动切回伴生模式并刷新凭据；同步核对登出/切号后 Watch Keychain 立即清空。
6. **服务端增量联动**：待服务端上线独立 Watch Device Token 与续期接口后，补测「iPhone 留家在线 + Watch 蜂窝外出」并发在线无踢线场景与超过 1 小时自动续期。
