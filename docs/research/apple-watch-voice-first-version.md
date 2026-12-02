# Cindy Apple Watch 实时双向语音对话（V1）

2026-12-02。本文记录 Cindy Apple Watch 连续实时双向语音对话 V1 的仓库现状盘点、架构与协议设计、状态机边界、可运行模拟验证结果、明确未验收的真机清单以及分阶段演进计划。

## 1. 仓库现状盘点

在本次改动之前，仓库的语音与穿戴能力实际状态如下：

| 模块 | 现有基础 | 与 Apple Watch V1 的关系 |
| --- | --- | --- |
| **桌面实时语音后端**（`apps/desktop/src/main/voice-conversation/`） | 已完整支持 OpenAI Realtime（`cindy/realtime`、`cindy/realtime-pro` 与 BYOK）、Qwen-Audio Realtime、GLM Realtime：16 kHz 连续上行流、服务端 VAD（OpenAI `silence_duration_ms: 850`）、24 kHz 流式 PCM 下行、实时插话打断与 `playedMs` 截断、静音零连接待机唤醒（`inputGeneration`）、断线重连、`handoff_task`。 | **零改动直接复用**。 |
| **跨端协议与传输**（`packages/device-link/src/voiceCall.ts`、Agent-Net） | 已有 `device-link:voice:call` 与 `device-link:voice:call:event`，同时运行在官方中转、自建中转与 Agent-Net 上；活通话操作走高优 `control` lane，`audio`/`ping` 标记 `continuable = false` 防切网重放陈旧音频，下行 `realtime-audio-chunk` 跳过 DEFLATE 压缩。 | **零新增通道、零线协议破坏**，自建中转无需升级。 |
| **iPhone 通话宿主与 CarPlay**（`apps/mobile/src/voice-call/`、`apps/mobile/src/carplay/`） | 已有 `MobileVoiceCallHost`、`MobileVoiceCallController`、`mobileVoiceCallStore`、`XdtMobileRealtimeAudio`（全双工硬件 AEC + 24 kHz 播放）与 `CarPlayCompanionBridge`（`CINDY_MOBILE_CARPLAY=1` opt-in）。 | Watch 挂入同一根级通话宿主与状态库，共享账号、伙伴解析（`local-db:bots:get`）与通话记录（`agentMeta.voiceCall`）。 |
| **watchOS 工程现状** | 仓库内 **无** watchOS App Target、**无** `WatchConnectivity` 原生模块，仅在 iOS Live Activity（`CindyAgentActivityWidget.swift`）里提供 Smart Stack 小尺寸任务进度卡片与通知镜像按钮。 | 本次新建 `CindyWatchVoice` iOS 模块、TS/Swift 同构协议与状态机、`CINDY_MOBILE_WATCH=1` opt-in watchOS Companion 插件与 SwiftUI 端，以及可本地闭环的模拟器客户端。 |

## 2. V1 架构：iPhone 伴生中继复用现有实时语音管线

V1 采用 **Apple Watch ↔ iPhone（WatchConnectivity）↔ 主力电脑桌面端（Device-Link / Agent-Net）↔ Realtime 模型供应商** 的伴生中继架构：

- **不新建第二套账号、任务或后端语音协议**：复用同账号下的 `local-db:bots:get` 规范会话解析、`device-link:voice:call` 与 `device-link:voice:call:event`；桌面端仍持有模型供应商凭证、通话记录、自动重连和 `handoff_task`。
- **不破坏普通构建与签名**：iPhone 端暴露轻量可选原生模块 `CindyWatchVoice`（仅 iOS 链接）；watchOS App Target 装配插件 `apps/mobile/plugins/with-watch-voice.js` 默认关闭，仅在设置 `CINDY_MOBILE_WATCH=1` 时向 Xcode 工程注入 `CindyWatch` Target，避免在尚未配置 `.watchkitapp` App ID 与描述文件的日常构建 / EAS 流水线中阻塞签名。
- **不伪造脱离 iPhone 的独立通话**：当 iPhone 远离或不可达时，V1 明确标记 `away_standalone` / `nearby_paired_unreachable` 并引导靠近 iPhone，不假装手表已具备独立直连服务端的能力。

```mermaid
flowchart LR
  subgraph Watch["Apple Watch (watchOS 10+ / Simulator Harness)"]
    Mic["AVAudioEngine 16kHz PCM + WatchAudioChunker (VAD/Pre-roll/DTX/Barge-in)"]
    SM["WatchVoiceSessionMachine (Phase/Wrist/Proximity/Generation)"]
    JB["WatchPlaybackJitterBuffer + IMA-ADPCM Decode -> AVAudioPlayerNode"]
  end

  subgraph Phone["iPhone (Cindy Mobile)"]
    WC["CindyWatchVoice (WCSessionDelegate)"]
    Bridge["WatchVoiceBridge + WatchVoiceAudioBridge"]
    Host["MobileVoiceCallHost + MobileVoiceCallController"]
  end

  subgraph Desktop["主力电脑 Cindy Desktop"]
    RVB["RemoteVoiceCallBridge -> VoiceConversationService -> Realtime Provider"]
  end

  Mic -->|"CW binary frame (IMA-ADPCM 4:1)"| WC
  SM <-->|"WCSession message / applicationContext"| WC
  WC <--> Bridge
  Bridge <-->|"MobileVoiceCallAudioHandle (watch_audio)"| Host
  Host <-->|"device-link:voice:call & :event (Device-Link / Agent-Net)"| RVB
  WC -->|"CW binary frame (16kHz IMA-ADPCM)"| JB
```

## 3. WatchConnectivity 协议与 4:1 IMA-ADPCM 音频帧

### 3.1 控制消息（property-list 字典，经 `sendMessage` / `updateApplicationContext`）

- 协议版本：`WATCH_VOICE_PROTOCOL_VERSION = 1`（TS：`apps/mobile/src/watch-voice/protocol.ts`，Swift：`apps/mobile/modules/cindy-watch-voice/ios/CindyWatchVoiceCodec.swift`）。
- **Watch → iPhone**：`hello`、`sync_roster`、`select_companion`、`start_call`（支持 `watch_audio` 与 `phone_audio` 双音频模式）、`set_muted`、`interrupt`（携带 `playbackGeneration` 与 `{ itemId, playedMs }`）、`end_call`、`wrist_state`、`playback_progress`、`audio_route_changed`、`ping`。
- **iPhone → Watch**：`snapshot`（经 `updateApplicationContext` 持久同步伙伴列表、选中伙伴、不可用原因与当前通话快照）、`call_state`、`transcript`（最多 12 条紧凑字幕 + 实时草稿）、`stop_playback`、`audio_cue`、`pong`。
- 伙伴选择按 `cindy:watch:companion:v1:<realm>:<userId>` 隔离持久化，默认选中 Cindy，不污染手机主界面的当前打开任务。
- iPhone 原生桥在两种控制消息出口递归省略可空字段。手表将 `snapshot` 中缺失的 `call` 解释为当前无通话，并停止此前已建立通话的采集和播放。
- 取得 `callId` 前，以 `startRequestId` 将 `start_call`、`cancel_start` 和通话快照关联；取消只作废对应拨号，晚到结果不再启动手表麦克风。旧端仍可按已有 `callId` 挂断；未识别预拨号取消的旧版 iPhone 不会提供这段取消能力。

### 3.2 二进制音频帧（`"CW"` Frame over `sendMessageData`）

WatchConnectivity 蓝牙传输带宽与突发吞吐受限，原始 16 kHz 上行（32 KB/s）+ 24 kHz 下行（48 KB/s）合计约 80 KB/s 极易引发积压抖动。V1 定义 24 字节大端固定头 + 可选 `itemId` + 自包含 **4-bit IMA-ADPCM** 载荷：

- **压缩比 4:1**：每帧 80 ms @ 16 kHz（1,280 样本 = 2,560 B PCM16）压缩后仅 **644 B**（4 字节包头 + 640 字节 ADPCM 数据），单向带宽降至 **~8 KB/s**；每帧自带初始 `predictor` 与 `stepIndex`，单帧丢包不影响后续帧解码，且 TS 与 Swift 实现保持 bit-exact 一致（已由交叉 golden 向量单测覆盖）。
- **下行重采样**：桌面端下发的 24 kHz PCM 在 iPhone 侧线性重采样至 16 kHz 并编码为 IMA-ADPCM 发往手表，大幅降低蓝牙负载并保持清晰语音频带（8 kHz 奈奎斯特频率覆盖人声主能量区）。
- **帧头关键字段**：`magic="CW"`、`version=1`、`direction(uplink|downlink)`、`codec(pcm16|ima_adpcm)`、`flags(SPEECH_ACTIVE|DONE|BARGE_IN|SILENCE_DTX)`、`sampleRate`、`seq`（单调序号供抖动缓冲重排）、`generation`（`playbackGeneration` 栅栏防旧回答回放）、`timestampMs`、`itemId`、`payload`（单帧上限 16,384 B）。

## 4. 状态机与核心交互策略

`WatchVoiceSessionMachine`（TS）与 `CindyWatchVoiceSessionState`（Swift）实现了同一套确定性状态模型：

| 场景 | 状态流转与策略 |
| --- | --- |
| **连续说话与 VAD 切片** | 启动通话后进入 `listening`，连续 80 ms 帧切片，无需按住说话；维护 240 ms pre-roll 环形缓冲防丢首字；动态噪声底估计 + 120 ms 起音确认；语音结束后保持 **1,400 ms hangover**（大于 OpenAI Realtime 服务端 850 ms `silence_duration_ms`，确保服务端稳定判停）；静音段可发零载荷 `SILENCE_DTX` 保活帧省电省带宽。 |
| **流式回复与抖动缓冲** | 下行音频按 `seq` 排序、只丢弃过期代次，不删除有效回复中间的音频。手表最多向播放器提前排入两块；在音频块实际播完后回传 `playback_progress(itemId, playedMs)`，空结束帧等待前面的音频播完。待播超过 120 秒、8 MiB 或 4,096 包时显式结束通话，而不是跳过音频继续。 |
| **打断 / 插话（Barge-in）** | 支持三种打断路径：(1) **自动声学插话**：播报期间结合输出路由使用分级阈值（手表外放 `watch_speaker` 需更高能量与持续帧以防自激，AirPods/蓝牙耳机 `bluetooth_headphones` 更灵敏）；(2) **手动打断**：点按表盘立即停止播放并重回聆听；(3) **服务端打断**：收到 `stop_playback` 递增 `playbackGeneration`。本地打断立即递增 `playbackGeneration`、清空播放队列并上报当前 `{ itemId, playedMs }`，供桌面端精确截断模型记忆。 |
| **断线与重连** | 区分两类断链：(1) **桌面↔模型上游重连**（`source: 'realtime'`）：手表显示重连进度并在 `realtime-reconnected` 后无缝恢复；(2) **Watch↔iPhone 蓝牙短断**（`source: 'phone_link'`）：立即进入 **12 秒宽限期**，暂停音频收发但保留会话与字幕；宽限期内恢复则继续通话，超时则手表转入 `paused(error: 'phone_away')` 保留字幕，同时 iPhone 侧主动调用 `endCall()` 通知桌面端释放供应商连接（即使静音状态也不会残留僵尸会话）。 |
| **抬腕 / 落腕 / Always-On** | 监听 watchOS `scenePhase` 与 `isLuminanceReduced`：通话中落腕或进入 Always-On 息屏**不会挂断通话**（依托 `WKBackgroundModes: audio`），但立即开启 `lowPowerUi` 并向 iPhone 上报 `wrist_state`，iPhone 端停止向手表推送高频音频电平以控功耗；若用户在**静音状态下持续落腕超过 60 秒**，自动暂停通话并释放麦克风，防止长时间遗忘挂断；再次抬腕立即取消定时器并刷新完整字幕与状态。 |
| **iPhone 在身边 / 不可达 / 远离** | 状态机显式建模 5 种邻近状态：`not_paired`、`app_not_installed`、`nearby_reachable`、`nearby_paired_unreachable`、`away_standalone`。当非 `nearby_reachable` 时拒绝新发起通话并给出明确原因（`not_paired` / `phone_unreachable` / `phone_away`），绝不静默伪造本地成功或独立直连。 |
| **系统音频中断** | 遇到 watchOS 来电、Siri、闹钟等 `AVAudioSession.interruptionNotification`（`.began`），立即暂挂采集与播放并保持通话；若系统结束中断时给出 `.shouldResume`，自动恢复采集与 `listening` 阶段。 |
| **iPhone 锁屏保活** | Watch 发起的通话与 CarPlay 共用 `MobileVoiceCallHost` 的 `holdBackgroundConnection()` 与 `background: true` 链路调用，iPhone 锁屏切后台时不中断 Watch 实时通话。 |

## 5. 冷更边界与向后兼容矩阵

| 客户端 / 宿主组合 | 行为与降级 |
| --- | --- |
| **新版 iOS（含 `CindyWatchVoice`）+ `CINDY_MOBILE_WATCH=1` watchOS App + 新版桌面** | 完整 Apple Watch 双向实时语音通话（支持 `watch_audio` 与 `phone_audio` 模式）。 |
| **新版 JS OTA 运行在旧版 iOS 原生安装包**（无 `CindyWatchVoice`） | `requireOptionalNativeModule('CindyWatchVoice')` 返回 `null`，`WatchVoiceBridge` 自动静默退化为空操作，手机与 CarPlay 功能零影响。 |
| **Android 端** | `Platform.OS !== 'ios'` 且 `CindyWatchVoice` 仅声明 `platforms: ["apple"]`，Android runtime fingerprint **零变化**。 |
| **新版 Watch/iOS + 旧版桌面**（未支持 `device-link:voice:call`） | 桌面返回 `CHANNEL_NOT_ALLOWED`，iPhone 映射为 `unsupported_host` 并同步到手表，提示更新主力电脑上的 Cindy。 |
| **新版 Watch/iOS + 未升级自建中转** | 复用既有 `device-link:voice:call` 与 `device-link:voice:call:event`，未新增任何协议字段或通道，自建中转透传即可互通。 |

Runtime fingerprint 对比（相对于分叉基线 `origin/main`）：
- **iOS**：`11424ad1b77905277566217dd7e0b06723c51fcc` → `2677b2dcc0dcd8ddb0f8bb9b0d8854170528449c`（**预期变化**：新增 iOS-only `apps/mobile/modules/cindy-watch-voice` 原生模块，正式开启需随 iOS 原生冷更发布）。
- **Android**：`54cda0c82ccc9d145eecb300156abe8094149e93` → `54cda0c82ccc9d145eecb300156abe8094149e93`（**完全不变**）。

## 6. 已验证项与真机待验收清单

### 6.1 本机已自动验证项

- **TS 协议、IMA-ADPCM、VAD/打断与状态机单测**（`watchVoiceProtocolAndState.test.ts`，16/16 通过）：二进制帧编解码与畸形包拒绝、IMA-ADPCM 4:1 压缩与 TS/Swift golden 向量一致、24 kHz→16 kHz 重采样、VAD pre-roll/hangover/DTX、路由分级打断、抬腕/落腕/静音自动暂停、iPhone 远离宽限与拒绝策略、watchOS 音频中断恢复、抖动缓冲重排、以及 `with-watch-voice` `Info.plist` 生成契约。
- **端到端模拟闭环测试**（`watchVoiceBridge.test.tsx`，3/3 通过）：挂载真实 `WatchVoiceBridge` + `MobileVoiceCallHost` + `MobileVoiceCallController` + `SimulatedAppleWatchVoiceClient`，验证完整双向语音往返、iPhone 锁屏保活、声学打断 + `playedMs` 回传、桌面实时重连恢复、Watch 远离超时清理桌面会话、旧桌面 `CHANNEL_NOT_ALLOWED` 与旧 iOS `nativeModule=null` 降级。
- **Swift 原生测试与双 SDK 类型检查**：
  - `swift test --package-path apps/mobile/modules/cindy-watch-voice`（5/5 通过）：Swift 侧二进制帧、IMA-ADPCM golden 向量、状态机邻近/落腕/打断规则。
  - `watchsimulator` SDK（`arm64-apple-watchos10.0-simulator`）`swiftc -typecheck` 全量 5 个 watchOS Swift 文件 0 错误。
  - `iphonesimulator` SDK（`arm64-apple-ios16.4-simulator`）`swiftc -typecheck` 全量 3 个 iOS Swift 文件 0 错误。
- **既有回归与工程门禁**：Mobile `typecheck`、`nativeAppConfig.test.ts`、`mobileVoiceCallController.test.ts`、`carPlayCompanionBridge.test.tsx`、`mobileNativeBoundaryContracts.test.ts`、`fingerprintConfig.test.ts`、`test:scope`、`check:test-hygiene`、`check:i18n-glossary`、`check:dev-docs` 全部通过。

### 6.2 真机验收清单（⚠️ 当前环境未完成，合并前或发布前必须实测）

当前开发机虽安装了 Xcode `watchos` / `watchsimulator` SDK，但 **未安装 watchOS Simulator Runtime、无已配对实体 Apple Watch 真机、且尚未在 Apple Developer 后台为 Watch 扩展签发 `.watchkitapp` App ID 与描述文件**。以下项目均为**未验证项**，禁止在未完成前宣称真机可用：

1. **Xcode 工程装配与签名构建**：在启用 `CINDY_MOBILE_WATCH=1` 后执行 `expo prebuild` 并在 Xcode 中验证 `CindyWatch` Target 的 `.watchkitapp` Bundle ID（`<iosBundleId>.watchkitapp`）、Entitlements、App Groups / Provisioning Profile 与真机安装。
2. **watchOS Simulator Runtime 启动验证**：下载安装 watchOS Simulator Runtime 后，在配对的 iPhone Simulator + Apple Watch Simulator 中验证 `WCSession` 激活、`updateApplicationContext` 伙伴同步与 UI 布局（含 41mm/45mm/49mm Ultra 屏幕适配）。
3. **实体 Apple Watch 音频往返与回声实测**：
   - 手表自带扬声器 + 麦克风外放模式下，验证实际声学回声、是否误触发自动打断，以及是否需要调整 `watch_speaker` 的打断阈值（当前默认 `0.18` RMS / 3 帧）。
   - 配对 AirPods / 蓝牙耳机（HFP）模式下，验证端到端往返延迟、声学打断灵敏度与 `AVAudioSession` 路由切换。
4. **WatchConnectivity 真实蓝牙带宽与抖动实测**：验证 80 ms / 644 B IMA-ADPCM 双向帧（~16 KB/s 总计）在实体手表蓝牙链路上的真实延迟、`sendMessageData` 回调背压与丢帧恢复表现。
5. **落腕 / Always-On 息屏后台存活**：验证真机落腕进入 Always-On 与锁屏状态下，`WKBackgroundModes: audio` 是否稳定维持实时通话不断链，以及静音落腕 60 秒自动暂停的触感与体验。
6. **iPhone 锁屏后台唤起与电量 / 发热基准**：验证 iPhone 在口袋锁屏状态下由 Watch 发起通话的 `WCSession` 唤醒时延、15 分钟连续通话的 Watch 电量消耗与 CPU 温度，以及 iPhone 远离走出蓝牙范围（> 10m）后 12 秒宽限期与重新走近恢复表现。
7. **系统音频中断实测**：在真机通话中验证来电、Siri 唤醒、计时器/闹钟打断后的自动恢复与资源释放。

## 7. 分阶段演进计划

- **Phase 1（本 PR，伴生中继 V1）**：完成 TS/Swift 同构协议与 4:1 IMA-ADPCM 编解码、VAD/打断/腕姿/邻近态状态机、iPhone `WatchVoiceBridge` + `CindyWatchVoice` 原生模块、复用 `MobileVoiceCallHost` / `device-link:voice:call` 管线、`CINDY_MOBILE_WATCH=1` opt-in watchOS Target 与 SwiftUI 应用、以及完整本地模拟闭环单测。
- **Phase 2（独立 Wi-Fi / 蜂窝直连）**：在 watchOS 侧引入轻量凭证安全分发（仅经已配对 iPhone 授权同步受限范围 Token）与独立 WebSocket/Agent-Net 客户端，当 `phoneProximity === 'away_standalone'` 且手表有独立网络时，支持直接连往主力电脑中继或 Cindy AI 语音网关。
- **Phase 3（watchOS 深度系统入口）**：支持表盘 Complication、Apple Watch Ultra Action Button 一键开聊、Smart Stack 实时通话小组件、以及与手机端通话的无缝设备接力（Watch ↔ iPhone ↔ CarPlay 一键切换音频输出设备）。
