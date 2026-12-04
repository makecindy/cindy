# 手机触觉反馈

只在用户主动操作时提供克制的短反馈：

- **即刻交互反馈**（仅表示按键／手势响应，不表示网络操作成功）：文件浏览分段选项变化、普通任务消息菜单展开、复制正文／代码与折叠思考／工具行、以及提问卡片选项切换使用 `selection`；新建任务入口（包括原生形变按钮）、创建提交、任务发送按钮、停止生成、权限审批／提问提交以及录音真正开始采集时使用 `commit`。掌机语音也沿用采集开始反馈，不在按下时重复触发。侧栏菜单按钮、任务浮窗按钮打开时也使用 `commit`；右滑拉出任务抽屉只在松手确认展开时反馈，短拉取消／系统中断、关闭、旋转后的常驻侧栏不反馈。
- **任务滑动发出反馈**（经 `invoke` 的 `onRequestWritten` 确认操作指令已成功写出到连接层，或离线收件箱本地待同步意图已落盘后即刻触发，不等远端回包；自动化确认弹窗取消、未连接／离线拒绝、被新状态取代、页面卸载或等待超过 4 秒均不触发）：任务行滑动已读使用 `read`；任务行滑动归档／取消归档，以及收件箱模式滑动完成（含离线本地排队，以及置顶／自动化任务的已读指令发出）均使用与拉出任务抽屉相同的单拍轻触感 `commit`（避免强震与双拍打扰）。半滑展开按钮、拖过阈值后拉回取消不反馈。

无滚动、流式输出或后台事件反馈。80ms 内的重复调用由原生层合并，不排队补播。

统一入口为 `src/platform/haptics.ts`，能力判定与播放在本地 Expo 模块 `modules/cindy-haptics` 中完成。模块通过 `supportedKinds` 声明原生支持的档位；旧原生包缺少新档位时，`read` / `archive` / `success` 自动平滑降级到旧包支持的 `commit`，缺少模块的老包、Web 与原生错误都保持静默，不阻断操作。

- iOS：`CHHapticEngine.capabilitiesForHardware().supportsHaptics` 为真且 App 在前台，才调用与前台窗口绑定的 UIKit 反馈生成器，由系统控制触觉策略：
  - `selection`：`UISelectionFeedbackGenerator.selectionChanged()`
  - `commit`：`UIImpactFeedbackGenerator(style: .light).impactOccurred()`
  - `read`：`UIImpactFeedbackGenerator(style: .rigid).impactOccurred(intensity: 0.55)`（清脆轻盈）
  - `archive`：`UIImpactFeedbackGenerator(style: .soft).impactOccurred(intensity: 0.9)`（原生保留档位，当前任务滑动改走 `commit`）
  - `success`：`UINotificationFeedbackGenerator.notificationOccurred(.success)`（原生保留档位，当前任务滑动改走 `commit`）
  切换窗口与模块销毁时主动移除旧窗口上的全部反馈 interaction，避免窗口保留失去引用的生成器。无 AudioServices 振动回退。录音模块在自己拥有的音频会话期间允许系统触觉，释放时恢复此前值，包括远程播放已接管类别的情况（只恢复触觉标志，不停用远程播放）；保活期内重新取得会话时保留最初的标志快照；否则录音预热、采集及保活窗口会抑制发送等交互反馈。不播放录音开始音效。
- Android：API 30+、窗口有焦点、系统触觉开关开启，且对应硬件原语经 `areAllPrimitivesSupported(...)` 明确为真，才组合播放：
  - `selection`：`PRIMITIVE_TICK`（0.35）
  - `commit`：`PRIMITIVE_TICK`（0.55）
  - `read`：优先 `PRIMITIVE_CLICK`（0.42），否则 `PRIMITIVE_TICK`（0.50）
  - `archive`：API 31+ 优先 `PRIMITIVE_LOW_TICK`（0.72），否则 `PRIMITIVE_TICK`（0.65）（原生保留档位，当前任务滑动改走 `commit`）
  - `success`：优先双拍 `PRIMITIVE_TICK`（0.42）+ 65ms + `PRIMITIVE_CLICK`（0.72），否则双拍 `PRIMITIVE_TICK`（0.42 + 65ms + 0.78）（原生保留档位，当前任务滑动改走 `commit`）
  能力未知、查询异常、旧马达直接跳过。不能仅凭系统版本、hasVibrator 或幅度控制放行；不调用传统时长／波形振动，也不使用可能降级的预设效果。

依据：[Apple 硬件能力检测](https://developer.apple.com/documentation/corehaptics/preparing-your-app-to-play-haptics)、[Android 原语支持检查](https://developer.android.com/develop/ui/views/haptics/haptics-apis)。

## 发布与验收

原生能力检测与新增原生触觉档位（`read` / `archive` / `success` 及 `supportedKinds`）会改变 iOS 与 Android 的 runtime fingerprint，需随双端新原生包交付。存量旧包在通过 OTA 收到新 JS 后，会自动探测并平滑降级到已有的 `commit` 反馈，不会报错或退化为静默；升级新原生包后已读自动获得 `read` 差异化触感，归档与完成统一使用旧／新原生包都支持的单拍 `commit`（可随纯 JS OTA 直接生效，无需改动原生模块指纹）。

单测覆盖可选桥接缺失、旧包能力降级、新包直传、能力拒绝、成功调用、同步／异步异常，以及滑动归档／已读／收件箱完成在成功、取消、失败、取代、卸载与超时场景的触发边界；不能代替真机硬件验证。发布前用支持 Core Haptics 的 iPhone、支持线性原语的 Android、传统振动 Android，分别检查滑动已读／归档／收件箱完成（含清空最后一项）的手感、系统关闭触觉、快速连划与后台无反馈。模拟器无法验证手感。

原生音频设置恢复回归：在 macOS 手动运行 `node scripts/test-mobile-recording-haptics-native.mjs`。脚本编译并执行生产会话方法，以内存音频会话替身验证播放接管、保活重用、重新取得会话、重复释放和激活失败；不访问麦克风，不能代替真机音频验收。
