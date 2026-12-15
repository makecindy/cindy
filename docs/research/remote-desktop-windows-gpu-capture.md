# Windows 远程桌面 GPU 零拷贝采集设计

状态：设计稿，待评审。适用范围：Windows 被控端解锁态的屏幕视频采集。锁屏、UAC 等安全桌面继续使用 `windows-host` 现有采集。

## 1. 背景与实测

测量方法：被控端（Home-PC，Windows 11 25H2，3840×2160 @150%，RTX 显卡）置顶 600×600 红绿翻转窗口；控制端（XD-PC）注入左键，读屏检测色块变化，每组 25～60 次。被控端在采集渲染进程用 `MediaStreamTrackProcessor` 逐帧取样，测试窗口在 `MouseDown` 入口记录 `GetSystemTimePreciseAsFileTime`。

| 版本 | 端到端 p50 | 端到端 p90 | 被控端「窗口收到点击 → 采集到变化帧」p50 |
| --- | --- | --- | --- |
| 本 PR 起点 | 168～183 ms | ～200 ms | 70 ms |
| 观看端零播放延迟 | 141～143 ms | 169 ms | 70 ms |
| + WGC 零赫兹采集 | 122 ms | 159 ms | 60 ms |
| UU 远程（同一测法） | 65 ms | 79 ms | — |

被控端其它环节：渲染进程收到点击 → 窗口收到 `MouseDown` 约 11 ms；硬件编码（`MediaFoundationVideoEncodeAccelerator`，NVIDIA H.264 MFT）每帧约 15 ms；采集帧率在要求 60 fps 时只有 35～40 fps。

结论：剩余差距主要在 `getDisplayMedia` 采集链路，约 35～45 ms。

## 2. 根因

Chromium 桌面采集（WGC 或 DXGI）把每帧 4K BGRA 从 GPU 回读到内存（约 33 MB/帧），经共享内存送进渲染进程，再由 WebRTC 在 CPU 上转 I420、按 `scaleResolutionDownBy` 缩放，最后上传给硬件编码器。4K 下这条 CPU 往返既增加单帧延迟，又把采集帧率压到 40 fps 以下。

试过的低成本改法：在 `getDisplayMedia` 约束里限制 2560 边长。被控端「点击 → 采集」p50 从 70 ms 变为 90 ms，帧率降到 29，已否决（与 `85a8bb443ef` 的回退结论一致）。

对照：UU 远程的 `streamer.dll` 导入 `d3d11`/`dxgi`，包含 `IDXGIOutputDuplication` 与 `NvEncodeAPICreateInstance` 字符串，说明它在 GPU 内完成采集和编码。本结论只来自导入表与字符串，未做反编译。

## 3. 方案

保留现有 WebRTC 发送链路、码控与编码器协商，只替换视频源：

```
DXGI Desktop Duplication（D3D11，事件驱动）
  → D3D11 VideoProcessor：BGRA 4K → NV12（编码分辨率），GPU 内完成
  → 共享纹理环（NT handle，NV12 带 keyed mutex）
  → main：electron.sharedTexture.importSharedTexture → sendSharedTexture
  → 采集窗口 preload：getVideoFrame() → drawImage 到 DOM canvas
  → 页面：canvas.captureStream() 视频轨
  → RTCPeerConnection → Chromium 硬件编码（GPU 帧，免 CPU 转换）
```

### 3.1 原生采集模块（`windows-host` 新增 `gpu_capture.rs`）

- 设备：在 Chromium GPU 进程所用的适配器上创建 D3D11 设备。main 通过 `app.getGPUInfo` 取得活动 GPU 的 vendorId/deviceId（有 LUID 时优先用 LUID）传给原生，原生按此枚举并匹配 `IDXGIAdapter`。输出所在适配器与之不同（混合显卡笔记本）时，首版回退到现有路径。
- 采集：`IDXGIOutput5::DuplicateOutput1`（支持 BGRA，HDR 输出请求 `R16G16B16A16_FLOAT` 再转换）。`AcquireNextFrame` 只在内容变化时返回，天然零赫兹。超时用 1 帧周期，用于检查停止信号。
- 转换缩放：`ID3D11VideoProcessor` 一次完成 BGRA→NV12 与缩放到 `captureMaxEdge` 档位，输出写入 3～4 张 `D3D11_RESOURCE_MISC_SHARED_NTHANDLE | SHARED_KEYEDMUTEX` 的 NV12 纹理环。
- 光标：画进画面。`GetFramePointerShape` 取形状，按单色（AND/XOR）、彩色（alpha）、带掩码彩色三种类型在 GPU 副本上混合，与系统光标一致；只有光标移动时也出新帧，时间戳取 `LastMouseUpdateTime`。
- 失效处理：`DXGI_ERROR_ACCESS_LOST`（分辨率变化、切换桌面、全屏独占）时重建；连续失败或进入安全桌面时上报，由上层切回 `windows-host` GDI 采集。
- 接口（napi）：`GpuCapture.open({ x, y, maxEdge })` 按物理坐标选输出；`next(timeoutMs) → { slot, handle, width, height, presentUs } | null`，`release(slot)`，`close()`。槽位用尽时只保留最新一帧，等槽位释放后再转换，不报错。

### 3.2 main 进程

- `gpuCapture.ts`：管理原生会话的生命周期。每帧 `importSharedTexture`，用 `sendSharedTexture` 投递到采集窗口，所有引用释放后通知原生回收槽位。原生出错、投递失败或窗口销毁时停止，并通知渲染进程回退。
- 采集源选择：只在解锁态、非接力的 offer 上带 `gpuCapture` 标记；渲染进程经 `remote-desktop:gpu-capture` 请求启动。会话切换（锁屏/UAC）或显示器切换时停止 GPU 采集，发 `capture-reset { gpuFallback }` 换回 Chromium 采集。

### 3.3 采集渲染进程

- preload：`sharedTexture.setSharedTextureReceiver` 收帧 → `getVideoFrame()` → `drawImage` 到 `#cindy-gpu-capture` canvas（2D、`desynchronized`），每帧派发一次事件。实测在 Electron 42 中，把共享纹理 `VideoFrame` 从隔离世界传到页面世界，或把隔离世界创建的 `MediaStreamTrackGenerator` 赋给元素，都会让渲染进程崩溃；canvas 路线在隐藏窗口里也能稳定出帧，回环测得 present→解码 p50 约 10～15 ms。
- `gpuCaptureStream.ts`：创建 canvas，请求 main 启动，1.5 秒内没有首帧即失败，返回 `canvas.captureStream()` 视频轨。
- `captureHost.ts`：GPU 视频轨替代 `getDisplayMedia` 视频轨；需要声音且不走原生音频时，音频仍取自 `getDisplayMedia`。启动失败当场回退；运行中收到 `gpuFallback` 时用 `replaceTrack` 换回。`scaleResolutionDownBy` 固定为 1（已在 GPU 缩放），`contentHint` 保持 `motion`，交互期 60 fps 提速逻辑不变。

### 3.4 编码

首版沿用 Chromium 的 MF 硬件编码器：GPU 帧直接进 `MediaFoundationVideoEncodeAccelerator`，省掉 I420 转换与上传。之后如果编码仍是瓶颈（当前约 15 ms），第二阶段再评估原生 NVENC/AMF/QSV 加 `RTCRtpScriptTransform` 替换码流。这条路要自行处理关键帧请求、码率回调和配置一致性，复杂度高，不进首版。

## 4. 兼容与风险

| 风险 | 处理 |
| --- | --- |
| `sharedTexture` 是 Electron 实验 API，可能变化 | 封装在单一模块；Electron 升级时由原生采集集成测试兜底；不可用时回退 |
| 混合显卡、远程会话（RDP）、虚拟机无 DXGI 复制 | 能力探测失败即回退现有路径 |
| 每个输出的复制会话数量有限（与 OBS 等并存） | 创建失败回退，不抢占 |
| HDR / 10-bit 输出 | 首版检测到 HDR 时回退；第二阶段加色调映射 |
| 受保护内容显示为黑 | 与现状一致 |
| 多显示器、旋转、DPI 变化 | 复用现有显示器 id 与 `display-metrics-changed` 重建逻辑 |
| 安全桌面（锁屏/UAC） | 不进入 GPU 路径，继续 `windows-host` |
| 存量用户升级 | Windows 硬件加速可用时默认尝试 GPU 采集，设置 `XDT_REMOTE_DESKTOP_GPU_CAPTURE=0` 可关闭，失败时重新核验原显示器并回退；无数据迁移；协议不变，旧观看端无感 |
| 锁屏后解锁 | 首版回到 Chromium 采集，不重新进入 GPU 路径；后续补 |

## 5. 验证

- 单测：采集源选择与回退、槽位释放、积压丢帧、`ACCESS_LOST` 重建（原生部分用 `cargo test` 加交互式 Windows 集成测试，与现有 `windows-input` 测试方式一致）。
- 实机：同一测量脚本，目标是被控端「窗口收到点击 → 采集到变化帧」p50 ≤ 25 ms，端到端 p50 ≤ 90 ms、p90 ≤ 110 ms。另测 NVIDIA、AMD、Intel 核显各一台，外加混合显卡笔记本回退。
- 资源：被控端 CPU 占用与显存、30 分钟连续会话无泄漏（槽位与导入对象计数归零）。

## 6. 实测：首版接入（`2e9244b0e22`）

2026-12-14 18:05～18:20 同一时段 A/B/A，被控端 Home-PC（3840×2160，150%），观看端 XD-PC 最大化，连接走 TURN 中转，RTT 17～18 ms，编码帧率 30 fps，每组 50 次点击，无超时。被控端确认 GPU 组的 `#cindy-gpu-capture` 为 2560×1440，日志无回退。

| 组 | 采集 | 端到端 p50 | 端到端 p90 | 最大 |
| --- | --- | --- | --- | --- |
| A1 | GPU | 107 ms | 118 ms | 195 ms |
| A2 | GPU | 109 ms | 124 ms | 184 ms |
| B1 | Chromium（WGC） | 124 ms | 151 ms | 166 ms |
| B2 | Chromium（WGC） | 126 ms | 147 ms | 167 ms |
| A3 | GPU | 104 ms | 116 ms | 133 ms |
| A4 | GPU | 105 ms | 115 ms | 122 ms |

GPU 采集使 p50 降低约 19 ms、p90 降低约 32 ms，尾部明显收窄。距同期 UU（68/88 ms）仍差约 37 ms，剩余差距主要在编码、中转与重传、观看端解码显示与输入链路。

## 7. 已否决：开启 FlexFEC 与快速重传

2026-12-14 同一时段 A/B，两端同为 `1b4b198a7a1`，连接走 TURN 中转，RTT 15～17 ms，每组 50 次。

| 配置 | 端到端 p50 | 端到端 p90 | 重传包占比 | 收到 FEC 包 |
| --- | --- | --- | --- | --- |
| 基线 | 133 ms | 162 ms | 7.4% | 0 |
| `WebRTC-FlexFEC-03` + `-Advertised` + `WebRTC-Pacer-FastRetransmissions` | 134～135 ms | 170～172 ms | 6.5% | 60 秒内 3 个 |

协商成功（SDP 有 `FEC-FR` 组），但 libwebrtc 在低 RTT 下只用 NACK，FEC 几乎不发。延迟没有改善，已撤回。

重传包约 7%，但最终丢失为 0，说明中转链路上有乱序或突发丢包。每次重传会让该帧至少晚一个 RTT，这是 p90 偏高的来源之一。后续单独排查：优先争取 P2P 直连，并在中转时降低关键帧和大帧的突发。

## 8. 分阶段

1. 原生采集与 GPU 转换，命令行工具输出帧时间，验证延迟与帧率（约 1～2 天）。
2. main 与渲染进程接入 `sharedTexture`，灰度开关，回退链路（约 2 天）。
3. 多显卡与异常场景验证、指标与诊断（约 1～2 天）。
4. 视结果评估原生编码（第二阶段，另行立项）。
