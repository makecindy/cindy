# macOS 换窗观察接口

宿主和来宾分别运行观察器。两端使用预先分发的同一组信任材料。每个验收轮次冷启动一台专用来宾。

## 首次打开应用前

1. 专用 Apple Silicon 宿主使用 macOS 15 或更新版本。准备经审计的 APFS 测试镜像、辅助存储及其固定 SHA-256，镜像中只含合成账号、工件与测试工具。镜像的来源、凭据为空以及 Accessibility 已预授权均须由镜像提供方核验。
2. 受信任的宿主程序持有见证私钥，在私有目录以 `MacUpgradeImageWitness(seed:privateParent:key:)` 创建独占虚拟机。镜像摘要在克隆后测量。启动其 `machine`，从运行开始到结束周期调用 `answerPendingChallenges()`。同一邮箱只挂给这台虚拟机，宿主控制程序独占机器配置，全程禁用恢复外部快照、附加设备以及向邮箱放入个人文件。
3. 在来宾内挂载该轮独有的 VirtioFS 标签。将预先固定的公钥、镜像摘要、策略摘要和测试 UID 与预定安装路径交给 `withMacUpgradeGuest`。公钥须经独立受信渠道配置。来宾比较控制台用户、虚拟机标识、实际挂载和目标真实路径，并核验宿主对本轮随机挑战签发的活体设备清单。所有检查成功后才进入启动回调。
4. 镜像或证明缺失时保留 `blocked` 原因。宿主与来宾内的正本账号凭据均应与测试隔离。本接口无需更改默认钥匙串、搜索列表或窗口启动参数。

## 后继窗口

从本次 LaunchServices 启动事件取得候选 PID，在启动回调中用 `readBirth(pid)` 固定该 PID 所属测试用户的内核启动时刻。按同一轮的安装路径和工件身份调用 `observeMacSuccessor`，传入回调提供的 `readWindow`。原 PID、重用的 PID、其他应用、辅助窗口及非主页面都会使核验失败。

`publish(marker)` 应把新 UUID 作为合成业务通知经既有 Host 通道送到目标窗口。观察器只在同一 PID 的标准主窗口、打包主页面的可访问文本里查找该值；读取前后均复核身份。先用独立预检轮次确认 Accessibility 能观察目标。未授权、工具缺失或未能观察主窗口时，保留预检受阻项。

`observed` 仅证明指定窗口显示了本次标记，磁盘版本与来源提交是安装包证据。运行版本、Host 订阅、历史与待答仍需真实窗口和业务读回。日志观察器分别报告旧进程自然退出、原地替换和启动结果。完整成功收据须由上层组合各项独立证据生成。

## 旧进程退出后未开始解压

在独立来宾中分别覆盖允许和限制后台活动的情形，每轮从同一已签名旧版开始。记录系统版本、发起更新的版本、目标版本和后台活动状态。从 Finder 打开旧版，保持窗口在前台，等下载完成后点击「立即更新」。从终端运行脚本无法验证图形应用退出时的子进程生命周期。

若本轮 `cindy-update.log` 停在 `Process … exited, waiting for filesystem to settle`，先核对同一次尝试的 `Update script started`、安装路径和旧主进程 PID，确认没有后续 `Extracting:`。在来宾内用这次退出前后几秒的本地时间和旧主进程 PID 替换以下示例值，离线核对系统记录。

```sh
/usr/bin/log show --info --style compact \
  --start '2026-01-01 10:00:00' --end '2026-01-01 10:00:10' \
  --predicate 'process == "loginwindow" AND category == "quitsupport" AND eventMessage CONTAINS "Cindy"' |
  node scripts/packaged-attach/upgrade/mac-background-exit.mjs 123
```

- `btm-terminated-subordinates` 表示同一次 Cindy 启动中，系统先列出 bash 和 sleep，再记录因后台任务管理（BTM）限制终止子进程，最后确认该 PID 及子进程均已退出。它不能单独证明某个 bash 的用途或具体退出信号。
- `inconclusive` 表示证据不足。日志过期、被隐去、格式变化或同一 PID 多次退出时，不据此排除系统干预。只分享分类和相对时间，勿上传原始日志。

该检查仅用于定位失败。回归时仍须确认预期路径自动打开目标版本、主窗口可用且不再提示同一补丁。若交接不可用，应能继续使用旧版并看到恢复指引，下一次启动不能因同一补丁再次自动退出。手动安装或重新打开应用不计作自动升级成功。
