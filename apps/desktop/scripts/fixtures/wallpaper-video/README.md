# macOS 动态壁纸实测

在仓库根目录使用本地 Node、pnpm 依赖、Electron 和 Xcode 命令行工具运行。默认用屏幕角落的 160 × 100 pt 无焦点小窗，忽略鼠标，不置顶。测试中会短暂显示壁纸、遮挡窗和最小化动画。建议在空闲桌面串行运行，避免切换空间、锁屏或移动其他窗口。

```sh
export PATH="$HOME/.local/bin:$PATH"
node apps/desktop/scripts/benchmark-wallpaper-video.mjs --uhd --rounds 1 --seconds 5
```

- 默认只测仓内 `cindy-studio.mp4`（2304 × 1440、24 fps）。`--uhd` 额外用 AVFoundation 把相同素材等比放大、裁切并重新编码为 3840 × 2160、24 fps 的临时视频。解码和画布采用源分辨率，窗口大小固定。
- 仅在允许打断当前输入的独立桌面上加 `--focus`。默认只验证失焦可见。该选项会尝试让测试窗口取得焦点，未取得焦点时报告失败。
- 标准输出为逐行 JSON。第一行是运行环境，之后每行对应一个场景和一次采样，最后一行汇总失败项。退出码 0 表示通过，2 表示完成测量且发现异常，其他非零值表示运行出错。临时用户目录、编译输出和视频会在退出时清理。
- 使用生产版 React、实际 `WallpaperVideo`、共享样式、窗口广播、原生观察器及 preload 订阅。生产原生模块和独立取样模块分别构建到临时目录，取样模块不发送控制信号。未启动完整 Cindy、真实任务、语音、投影或录屏。

## 读数和对照

每步操作结束后等待 1 秒，再采样指定秒数。遮挡窗完整覆盖测试窗，前后两次通过 AppKit 查询本进程测试窗口的 `NSWindow.occlusionState`。若原生可见性与场景冲突，先排除外部干扰。对比 `nativeAtStart`、`nativeAtEnd`、`shown`（Electron）、`visible`（页面）、`gated`（共享隐藏标记）和 `wallpaperOccluded`（壁纸专用信号），可以定位哪一路信号未送达。

| 场景 | 操作及预期 |
| --- | --- |
| static / visible / focused | 静态不创建视频，动态失焦可见和可选的聚焦态持续播放 |
| covered / coveredThenBusy / uncovered | 默认后台节流先遮挡，随后关闭后台节流，移开后恢复 |
| minimized / restored、hidden / shown | 最小化和隐藏暂停，恢复时只有一个待执行的帧请求 |
| busyCovered | 复现任务运行时的 `setBackgroundThrottling(false)`，再用同一扇窗遮挡 |
| busyPartial / busyRevealed / busyRecovered | 依次移至半遮挡、完全移开、再次完全遮挡 |
| projected / projectedAway / projectedAgain / projectionClosed | 仍完全遮挡时，调用与投影状态回调相同的壁纸入口，确认投影例外、离开遮罩优先、移除遮罩后恢复、投影结束后暂停 |
| coveredAfterBusy | 遮挡窗保持不动，重新允许后台节流，检查是否收到补发的可见性变化 |
| awayCoverControl / uncoveredAfterBusy | 仍遮挡时在隔离进程内开启离开遮罩信号，验证现有非物理隐藏广播，随后撤去遮挡窗并关闭信号 |
| busyMinimized / busyRestored、busyHidden / busyShown | 关闭后台节流，单独检查主进程对最小化和隐藏的广播 |
| switches / remounts / released | 连续隐藏恢复 10 次、静态动态切换 5 次、最后切回静态，检查待执行回调峰值、源重置与 DOM 清理 |

- `cpu` 是进程累计 CPU 时间增量除以墙钟时间，100% 相当于一个逻辑核心。`GPU` 是 Electron GPU 进程的 CPU 开销。它不代表 GPU 硬件利用率。
- `energyNj` 是 macOS `proc_pid_rusage(RUSAGE_INFO_V6)` 中 `ri_energy_nj` 的进程增量，单位 nJ。只能在相同采样时长下比较。计数不可用时为 null。该值不覆盖整机、显示器或所有硬件单元，不换算为瓦数。
- `draws` 和 `callbacks` 分别记录实际的 `drawImage` 和 `requestVideoFrameCallback` 调用。`p99Ms` 是本次采样内 `drawImage` 同步调用耗时的最近秩 P99，不包含 GPU 异步执行。低于 100 帧时它等于样本最大值。`decoded` 是 Chromium 的 `webkitDecodedFrameCount` 增量，`dropped` 是播放质量计数的丢帧增量。
- `lastDrawMs` 从操作前快照计时，包含系统最小化动画。null 表示快照后没有绘制。`pending` 是采样末尾待执行的帧请求数，`peak` 含切换过程。`released` 统计暂停且移除 src 后调用 load 的次数，配合 DOM、回调及解码计数判断应用释放情况，不证明系统层解码器或显存已全部回收。

部分可见、再次显示和投影例外场景要求每秒至少收到源帧率 90% 的回调。这个容差仅用于识别明显的测试失败。运行前还会创建 3 个无界面的测试窗，验证重复解绑、关闭窗口时丢弃排队回调和重新注册时回传初始状态。

## 基点与验证范围

基点为 `415cdbb767`。已有的 macOS 隐藏视频与画布路径（`78a585a47d`）、隐藏或静态取消帧请求与重复帧去重（#14845）、窗口显隐广播（#18164）和壁纸样式重算优化（#19140）均已保留。这里只测视频组件的绘制、解码和窗口生命周期。自动关屏、整页样式重算、真实直播采集和语音通话不在本次实测之内。

```sh
pnpm --filter desktop exec vitest run \
  src/renderer/components/layout/__tests__/WallpaperVideo.test.tsx \
  src/renderer/__tests__/hiddenAnimationGate.test.ts \
  src/main/__tests__/{wallpaperOcclusion,macosDesktopBlur,mainWindowBackgroundThrottling,live-projection-window}.test.ts \
  src/preload/__tests__/{wallpaperOcclusion,appearanceSettingsSnapshot,resourceUsageVisibility}.test.ts \
  --maxWorkers=1 --minWorkers=1
```

## 本机对照（2026-12-20）

Apple M6、macOS 27.2.1、Electron 42.11.16 arm64、缩放 1×。在同一工作树依次运行，未使用录制器或 DevTools。首轮排查在两种分辨率各跑 3 次，默认遮挡、最小化和隐藏均暂停。关闭节流后再遮挡，6/6 继续播放。保持遮挡重新开启节流，6/6 仍播放。随后加入原生读数、半遮挡及投影等对照，按下表复验。

### 修复前后

同一台机器、相同素材和操作顺序，修复前后各运行一次 `--uhd --rounds 1 --seconds 2`。每次 27 个场景 × 2 种分辨率。修复前没有壁纸专用观察器，54 个样本中 8 个失败（退出码 2）。修复后 54 个全部通过（退出码 0）。表内是等待 1 秒后，连续 2 秒的绘制次数 / 解码增量。

| 场景 | 2304 × 1440 修复前 | 修复后 | 3840 × 2160 修复前 | 修复后 |
| --- | ---: | ---: | ---: | ---: |
| 先遮挡再关闭节流 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| 关闭节流后完全遮挡 | 48 / 48 | 0 / 0 | 48 / 48 | 0 / 0 |
| 部分可见 | 47 / 48 | 48 / 48 | 47 / 48 | 48 / 48 |
| 再次完全遮挡 | 47 / 47 | 0 / 0 | 48 / 46 | 0 / 0 |
| 投影例外生效 | 49 / 48 | 48 / 48 | 48 / 48 | 48 / 48 |
| 投影中开启离开遮罩 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| 结束投影，保持遮挡 | 48 / 48 | 0 / 0 | 48 / 48 | 0 / 0 |
| 遮挡中重新开启节流 | 48 / 47 | 0 / 0 | 48 / 46 | 0 / 0 |
| 移开遮挡窗和离开遮罩 | 48 / 48 | 48 / 48 | 48 / 48 | 48 / 48 |

关闭节流后完全遮挡的进程读数如下。每格依次为渲染进程 / GPU 进程。能耗列由相同 2 秒采样窗口的系统进程计数换算为 mJ。

| 视频源 | CPU % 修复前 | CPU % 修复后 | 能耗 mJ 修复前 | 能耗 mJ 修复后 |
| --- | ---: | ---: | ---: | ---: |
| 2304 × 1440 | 5.63 / 10.76 | 0.04 / 0.18 | 18.486 / 39.844 | 0.096 / 0.304 |
| 3840 × 2160 | 6.48 / 12.80 | 0.07 / 0.18 | 9.368 / 20.362 | 0.180 / 0.274 |

此次修复后的隐藏样本中，最晚一次绘制出现在操作前快照后 542.3 ms（含最小化动画）。关闭节流后首次完全遮挡，原片和 4K 的最后绘制分别在 8.1 和 3.8 ms。全部样本待执行回调峰值为 1。原片和 4K 半遮挡时分别为 23.97 和 23.95 fps。

### 延长采样复验

修复后再运行一次 `--uhd --rounds 1 --seconds 5`，54 个样本全部通过。独立创建的 3 个窗口均通过原生观察器初态、重复解绑和关闭检查。原片、4K 失焦可见时分别绘制 121、120 帧，绘制 P99 为 0.4、0.5 ms。半遮挡时各 120 帧（23.98 fps），投影例外开启时各 121 帧，离开遮罩生效和结束投影后均为 0 帧。所有应暂停的场景在 1 秒后没有绘制、回调或解码增量，最后一次绘制最晚在 559.6 ms。未记录到丢帧或多个并行的待执行回调。两轮修复后实测合计 40 次隐藏恢复与 20 次静态动态切换，切换都重置了视频源，最终切回静态后视频和画布数量均为 0。

对应的 9 个测试文件共 106 项通过，另有 1 项 Windows 专用测试不适用于 macOS。Desktop 类型检查、工程门禁、单测卫生与 Host 通道检查均通过。

### 解释与限制

- `bootstrap-electron.ts` 在任务、语音通话或直播投影期间会关闭后台节流。实测完全遮挡时，AppKit 判断为不可见，Electron 窗口和页面仍会报告可见。原来的 `window-hidden-change` 不涵盖该情形。现在由主窗口专用的 AppKit 通知驱动壁纸暂停，其他 UI 的隐藏标记和后台节流策略维持原状。
- 原生观察器不可用、平台不支持时仍按页面可见性和公共隐藏广播处理。真实直播软件、系统级捕获、前台抢焦点、4K 全屏显示器、硬件解码器型号、系统显存回收和自动关屏未实测。投影场景仅调用主窗口接收投影状态的壁纸入口，未创建真实直播流。
- 各轮串行执行，同机其他进程和调度未受控，单个样本的 CPU 和能耗有波动，勿使用这些数字为分辨率排序。无管理员权限，未执行特权 `powermetrics` 采集。
