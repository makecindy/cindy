# Cindy CarPlay 伙伴实时通话

2026-11-30。默认呼叫 Cindy，在车端「伙伴」列表可以为 CarPlay 单独选择其他伙伴。
车端直接复用移动端伙伴实时语音通话能力（PR #13988 引入的 `MobileVoiceCallHost` / `MobileVoiceCallController`、`xdt-mobile-realtime-audio` 全双工 AEC 与 24 kHz 流式播放，以及 `device-link:voice:call` / `device-link:voice:call:event` 通道），不维护第二套车载音频协议或桌面宿主分支。

## 与桌面、手机实时语音通话的关系

主力电脑沿用 `RemoteVoiceCallBridge` 与伙伴设置里的实时模型与音色，持有供应商连接、凭证、通话记录、自动重连和任务交接；若伙伴未显式配置实时模型且账号可用 Cindy AI，桌面端自动回退默认实时模型。
声音由 iPhone 经共享全双工引擎采集并播放，开始后可连续说话、随时插话或语音告别。车端挂断后，已交给伙伴执行的工作按原任务继续。
手机历史页仍通过主任务里的 `agentMeta.voiceCall` 查看通话记录；若在车端通话期间解锁手机，手机端悬浮通话条与车端共享同一通话状态。
[桌面双向语音](https://github.com/makecindy/cindy/pull/11682) · [智谱](https://github.com/makecindy/cindy/pull/12752) · [Cindy AI Gateway](https://github.com/makecindy/cindy/pull/13681) · [实时模型别名](https://github.com/makecindy/cindy/pull/13850) · [转写别名](https://github.com/makecindy/cindy/pull/13880) · [手机通话记录](https://github.com/makecindy/cindy/pull/13522) · [手机实时语音通话](https://github.com/makecindy/cindy/pull/13988)

## Apple 官方支持范围

依据 [CarPlay 页面](https://developer.apple.com/carplay/) 与
[CarPlay Developer Guide](https://developer.apple.com/download/files/CarPlay-Developer-Guide.pdf)
（2026-10-13 版，第 8、9、12–15、27 页）：

- Voice-based conversational 是独立类别，最低 **iOS 26.4**；entitlement 为
  `com.apple.developer.carplay-voice-based-conversation = true`。
- 加入现有 iPhone App。语音是主要交互方式；语音类别允许 Voice Control、列表与信息（`CPInformationTemplate`）等模板，最大三层；本实现保持语音根页 + 伙伴列表 / 按需「实时字幕」两层。
- 本机 iPhoneSimulator 27.1 SDK 核实：CPVoiceControlTemplate 最多五状态，26.4 起支持
  actionButtons（最多两个）和导航按钮。实机观察到 iOS 27 会对 `CPVoiceControlState.backgroundImage` 叠加全屏 `systemThinMaterial` 毛玻璃模糊，因此背景图仅用于呈现伙伴主题色氛围光晕，实时字幕由原生多行 `CPInformationTemplate` 按需承担（通话默认留在语音主屏、不自动弹出字幕，通过语音主屏左上角「实时字幕」按钮一键进入）。
- entitlement 需 Apple 审核并同意附加条款，获批后启用 App ID 能力、重建 provisioning profile。
  指南要求 Xcode/Simulator 使用支持 CarPlay 的 profile。分发仍是含 CarPlay 能力的 iPhone App，
  需 Apple Developer Program、合适签名与 App Store 审核。开发签名的当前状态见[复测](#复测)第 2 步。
- Xcode 27 Device Hub 的 CarPlay Simulator 要求 **USB 连接真实 iPhone**。普通 iPhone
  Simulator 的 READY、截图、单元测试均不能证明 CarPlay 真机可用。
- **HomeView 独立结论：官方只明确承诺 CarPlay audio/video 应用可使用；语音类别未获明确承诺。**
  不把本应用申报为音视频类。尚无 HomeView 设备或兼容测试结果。

Apple 的 [scene 生命周期](https://developer.apple.com/documentation/uikit/managing-your-app-s-life-cycle)
和 [CarPlay 启动说明](https://developer.apple.com/videos/play/wwdc2020/10635/)明确：CarPlay 冷启动
不保证创建手机 scene。因此不能把任务页已挂载、UIApplication 的 active 状态或手机截图当作车端启动证据。

## 实现与边界

### 一个运行环境，两处入口

`plugins/with-carplay.js` 只在 `CINDY_MOBILE_CARPLAY=1` 时装配 CarPlay scene、entitlement
和共享根启动代码。普通构建仍走原 Expo SceneDelegate；增量 prebuild 关闭开关会移除该装配。
变换支持重复执行，遇到 Expo 生成入口变化会报错，不静默生成第二份 AuthProvider。

`CindyCarPlayBootstrap` 保留一个 Expo window：车端先连接时通过现有 factory 启动；手机随后
连接时接管同一 rootViewController。手机先启动时直接保留 Expo 创建的 window。保留 window
而非首次 root view 是为了接住 expo-updates 的根视图替换；没有绕过 Expo 原生更新委托或
JS 端的端点、OTA、登录启动闸门。车端先启动时收到的手机深链/活动/快捷操作，在 JS 根就绪后
转交原 Expo scene 方法。双场景和 OTA 的实际运行验收仍待真实 CarPlay 条件，不能仅凭编译宣称完成。

`CarPlayCompanionBridge` 位于已有 AuthProvider / DeviceLinkProvider 内，与通知桥并列，并与根部 `MobileVoiceCallHost` 共用同一 `mobileVoiceCallStore`。
车端活动状态由 CarPlay scene 提供，无需手机任务页挂载；任务页的临时原型绑定已移除。
同账号设备直接复用移动端实时语音通道 `device-link:voice:call` 与 `device-link:voice:call:event`（同时支持官方中转、自建中转与 Agent-Net）。参见[移动端伙伴实时语音通话协议兼容](../dev-rules/protocol-compatibility/mobile-companion-voice-call.md)。

### 伙伴选择、通话和后台音频

- `cindyCompanionIds` 按预设身份识别 Cindy。独立的车端选择仅保存伙伴 actor ID，以 realm 和账号隔离。手机上最后打开的任务不会参与选路。
- 用户点开始时重新查伙伴主力电脑，并经 `local-db:bots:get` 解析该伙伴的 canonical `sessionId`，再交由 `MobileVoiceCallHost` 发起 `device-link:voice:call`。需要同账号、远控允许、电脑在线且存在可用的实时语音模型。没有可用模型时，车端提示到主力电脑选择模型；旧版电脑或无本地通话能力的 Host 拒绝时，车端提示更新主力电脑上的 Cindy。
- 复用 `xdt-mobile-realtime-audio` 的全双工硬件 AEC 与 24 kHz 流式播放引擎（`.playAndRecord` / `.voiceChat`）。`allowBackground: true`（及 CarPlay 中途接入时的动态 `setAllowBackground`）仅在全双工语音通话启用，使手机锁屏后 CarPlay 通话（及 CarPlay 在线时的手机通话）不中断；普通手机听写与无 CarPlay 时的手机通话仍维持切后台立即停止。驾驶中切去导航地图或 CarPlay 主屏（`sceneWillResignActive`）保持通话在线，切回时不重复拨号；遇到导航播报等短时 `AVAudioSession` 音频中断时原生层暂挂并在系统发出 `.shouldResume` 后自动恢复采集、静音状态与单调音频序号；`VoiceProcessingIO` 与 `.voiceChat` 回退仅限 CarPlay / `.carAudio` 路由，普通手机通话保持原有硬件 AEC 与 `.allowBluetoothA2DP`；断开 CarPlay 仅结束 CarPlay 归属通话（手机已解锁时的手机发起通话可继续在手机端进行），挂断或切换账号立即释放 `AVAudioSession` 并随 `.notifyOthersOnDeactivation` 归还车载音频。
- 只有通话中使用音频；初始化和恢复分别使用有上限的系统后台时间，CarPlay 通话期间通过 `holdBackgroundConnection()` 保持链路在线并在结束或出错时释放（手机从锁屏解锁回前台时不因超过 10s 后台阈值而强拆已显式保活的实时通道）。停止、切换伙伴、车端断开和账号变化会立即清理控制器并丢弃迟到的录音或下行音频；锁屏期间关闭 20 Hz 电平派发并让 `VoiceLevelBars` 走原生驱动 `transform: scaleY`、隐藏未打开的字幕与语音设置 Modal，避免锁屏后台触发 iOS `cpu_resource_fatal` 强杀。
- 模板有不可用、就绪、聆听、处理和播报五种状态，支持开始、静音/取消静音、挂断、按需打开原生「实时字幕」（`CPInformationTemplate`，内置底部静音/挂断按钮）、切换伙伴和重试。列表按在线优先展示伙伴、所在电脑名称与在线状态，采用原生模板和本地化文案。

**锁屏冷启动的凭证路径已实现（2026-11-13 经用户确认），尚待签名真机验收：**
CarPlay 启用构建仅将以下精确槽位改为 `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`：

- `xdt.mobile.deviceId`；
- `cindy.agent-net.official.v2.` 后接 64 位小写十六进制摘要；
- `cindy.selfHostedRelay.credential.v2.` 后接 32 位小写十六进制摘要。

登录凭证的 `session.v1` / `accounts.v1` 沿用既有 `AFTER_FIRST_UNLOCK`（备份语义不变）。
原生 `CindyCarPlayCredentialAccess` 仅查询 Expo SecureStore `app:no-auth` / 旧 `app` 服务的
属性，不请求值；`SecItemUpdate` 只改访问档位，保留原设备标识、私钥和证书，不覆盖并发续期结果，
并发删除不重建。遇到额外生物认证或更强的密码保护不自动放宽。新写入及证书刷新走同一精确白名单。
缓存用户资料、OAuth 临时条目等不改；Android、Web 与关闭 CarPlay 的普通构建不启用该策略。

旧安装需在升级后解锁一次完成原地迁移；已迁移条目支持同一次开机后的锁屏读取，**每次手机重启后
仍必须先解锁一次**，新装机也需解锁完成登录和权限设置。访问属性检查之后还会实际读取设备标识，
任何读取错误都不能当成凭证缺失、触发身份重建。闸门在 protected-data 可用事件后重试；已经挂载的
运行环境不会因普通锁屏卸载。迁移部分失败可再次幂等执行，不清理凭证，也不写“已迁移”假标记。
本次对自建中转仅改本地访问档位，连接报文、签名、V1/V2 选择与服务器契约不变；身份和签名回归通过，
真实中转互通仍需要已登录签名包。

Apple 依据：[AfterFirstUnlockThisDeviceOnly](https://developer.apple.com/documentation/security/ksecattraccessibleafterfirstunlockthisdeviceonly)。
这项修改解除的是本地凭证读取阻碍，不代表系统后台调度、真实 CarPlay 启动或麦克风往返已经验收。

恢复故障半径：失败只结束本次 CarPlay 操作；保留原伙伴任务和手机连接的其他持有者；
同一 generation 的迟到结果不能继续发送，下一次用户明确开始会重新读取当前伙伴归属和 canonical task。

## 冷更和兼容

本次原生 scene、Swift 模块、PCM 选项与 config plugin 会改变 runtime fingerprint，冷更不可避免，
不能只发 OTA。现有安装包通过 optional native module 继续普通手机功能；原生选项缺省保留旧行为。
建议先 entitlement 开发签名测试包，车机验收后再安排正式原生发布；默认构建开关保持关闭。
现有后台 audio mode 已由远程桌面 PiP plugin 提供，本次没有增加无关权限或静音后台服务。

## 复测

1. 在伙伴主力电脑运行含本改动的桌面版。打开该伙伴语音设置，选好可用的实时语音模型与音色，确认远控允许本手机连接。
2. 用 `CINDY_MOBILE_CARPLAY=1` 构建 iPhone 原生包。2026-11-30 已在重新打开的 Apple 后台确认 App ID 启用该能力。重新生成开发描述文件后，在文件和签名 App 中分别核实 `com.apple.developer.carplay-voice-based-conversation = true`。主 App 及四个扩展均通过签名检查，其开发描述文件均覆盖两台测试 iPhone。新包内嵌 Release JS，无需运行 Metro。
3. 停车后在 iPhone 登录同一账号、允许麦克风，连接 CarPlay 车机或用 USB 连接支持的 iPhone 与 Device Hub CarPlay Simulator。从车端打开 Cindy，点「开始」，连续说两句，在伙伴回答中途插话，点「挂断」。
4. 切到另一个伙伴，再次呼叫，验证声音、通话记录和工作均归到所选伙伴。切断车载连接、切换账号、接来电，检查扬声器、麦克风和主机占用均释放。
5. 单独验证手机锁屏冷启动、车端先启动后的手机深链、OTA 替换根视图、CarPlay 明暗模板和真实车载回声。HomeView 单独验证。

### 当前实时通话的验证范围

2026-12-01 在合并最新 `main`（含 #13988 手机实时语音通话与 #14162 静音零连接待机唤醒）后，持续演进并真机验证 CarPlay 语音通话能力（含按需原生多行 `CPInformationTemplate` 实时字幕、切地图/锁屏/短时音频中断保活、CarAudio 路由隔离回退、手机↔CarPlay 通话接力与锁屏后台 CPU 看门狗修复）：

- Mobile TypeScript 类型检查（`pnpm --dir apps/mobile run typecheck`）通过。
- Mobile 定向 Vitest 单测（系统默认 `TMPDIR`、`LANG=zh_CN.UTF-8`、取消 `LC_ALL`/`LC_CTYPE`）：覆盖 `carPlayCompanionBridge.test.tsx`、`mobileVoiceCallController.test.ts`、`mobilePushRecovery.test.ts`、`mobileNativeBoundaryContracts.test.ts`、`mobileRealtimeAudio.test.ts`、`secureStorage.test.ts` 与 `mobileVoiceSettingsModel.test.ts` 全部通过。
- 原生校验：SwiftPM 凭证与头像路径单测（`swift test --package-path apps/mobile/modules/cindy-carplay`）、iOS 27 SDK `swiftc -typecheck` 与 Objective-C `clang -fsyntax-only` 全部通过。
- 仓库门禁：`pnpm check:dev-docs`、`pnpm check:test-hygiene`、`pnpm check:i18n-glossary`、`pnpm check:dco` 与 `git diff --check` 全部通过。
- 真机与模拟器实测：已通过 Xcode CarPlay Simulator + 真机 Release 签名包（`CINDY_MOBILE_CARPLAY=1`）完成端到端语音往返、原生多行实时字幕与锁屏后台 CPU 看门狗根因定位验证；真实车机路测与 HomeView 兼容仍按待验证项保留。

### 历史记录：旧独立车载通话协议、逐轮语音原型与锁屏迁移

以下证据来自改用共享移动端实时语音通话以前的构建（含 2026-11-29 模拟器回归与 2026-11-30 旧版开发签名包）。

复用 Cindy 设备插件管理的 iPhone Air / iOS 27.0，安装最终 workspace 编译的模拟器包。
插件整包内容校验 `matchesLocal=true` / `verification=confirmed`，App 启动成功。
实看 Light 普通手机首页、Dark 设置页；`cindy://settings` 在运行中和结束进程后冷启动均到达设置页。
这些截图使用 `--mock`，只证明手机路由和页面回归，不证明账号、CarPlay 或后台录音。
CarPlay 业务桥在该模式禁用，启动闸门不读取真实凭证，遵循既有 UI 演示隔离规则。

本轮 `sim:up` 曾在原生构建成功后因 Metro 源码标识过期/默认端口被其他 worktree 占用而
身份核对失败；仅停止本任务的 Metro，重启显式端口后经设备插件重新安装、全包校验和启动。
没有接管其他任务端口，没有把这次失败写成 READY。
未签名包的 expo-notifications 与 SecureStore 报钥匙串 `-34018`（缺少所需授权）；界面可看，
但本轮运行日志检查不算通过，不能据此验证真实登录。另有原有消息组件/模型元数据循环引用警告。
真实账号、签名钥匙串、OTA 和 CarPlay 生命周期仍需签名包与车载设备覆盖。

`check:dev-docs`、`check:test-hygiene`、`check:i18n-glossary` 和 `git diff --check` 通过。
95 项定向测试最终合跑 3.97 秒；模拟模式隔离调整后车端根桥 7 项再跑通过（3.52 秒）。
未运行整仓测试或 Android 整包；没有修改七处既有 agent-net TypeScript 错误。

### 锁屏凭证修改后的验证（2026-11-13）

- JS 定向九文件 111 项通过，合跑 3.62 秒：新增覆盖精确写入范围、关闭开关与 Android 不变、
  设备标识读取失败不重建、已迁移锁屏启动与首次解锁前不可读；既有账号失效、伙伴切换、
  官方身份持久化及自建中转签名回归一并通过。
- 原生生产迁移入口由 SwiftPM 测试注入 Keychain 端口，四项通过（测试执行 0.002 秒）：
  访问属性更新保留值和范围、并发删除不补写、锁屏新旧条目分流、缺 entitlement 不当成空库、
  更强保护不放宽；同时覆盖账户字段为字符串与 Data 的兼容。该测试不访问真实钥匙串。
  可复跑 `swift test --package-path apps/mobile/modules/cindy-carplay --scratch-path "$(mktemp -d)"`。
- 修改后的 iOS 模拟器整包重新构建通过（`BUILD SUCCEEDED`）；文档、测试卫生、术语与 diff 检查通过。
  完整 TypeScript 检查仍只有前述七处
  既有 agent-net `unref` 错误，未改相关源码。
- 本阶段未用未签名模拟器重复冒充锁屏验收。需取得正确签名与 CarPlay entitlement 后，分别验证
  旧安装解锁迁移、杀进程再锁屏从车端启动、重启后首次解锁前拒绝／解锁后恢复、多账号切换，
  并在官方和自建中转各完成一次真实语音往返。CarPlay 模板明暗、OTA 与 HomeView 仍按上方待验证项记录。
