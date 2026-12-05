# cindy-updater 高风险模块

> **状态**：权威开发规则（authoritative）
> **读取时机**：修改客户端自动更新链路（`cindy-updater` 或 Electron 侧更新服务）之前；更新包经
> 统一下载器下载，改它的传输、重试或超时行为同样属于更新链路的改动（#10938）
> **适用路径**：`apps/desktop/cindy-updater/**`、`apps/desktop/src/main/downloader/**`、`apps/desktop/src/main/update*.ts`、
> `apps/desktop/src/main/__tests__/update*`、
> `apps/desktop/src/main/{manifestService,linuxInstallation,windowsInstallationVersion,auto-update-settings-store}.ts`、
> `apps/desktop/src/main/agent-app-update/**`、
> `apps/desktop/src/main/agent-binaries/**/{background-update,startup-policy,factory-startup-update}*`

`cindy-updater` 负责桌面客户端的自动更新，由独立的更新器（`apps/desktop/cindy-updater/`，
Tauri 实现）与 Electron 侧的更新服务（`apps/desktop/src/main/updateService.ts`）组成。它是
分发层的高风险模块：一处改错会无差别影响所有已安装用户。

本文只约束「改动更新链路的开发门禁」，不涉及对外版本发布、签名与渠道等商业分发细节
（按既有决策不进公开开发文档）。

## 核心门禁

**任何合入 `makecindy/cindy` 的 `cindy-updater` 及其相关更新链路修改，都必须先与仓库维护者
确认后再动手。** 未经确认不得向主仓提 PR 或直推。个人或下游 fork 的自有分支合并与原样同步上游
提交按该 fork 自身的分支保护与维护者指令执行（见 [`development-workflow.md`](development-workflow.md)）。

- 收到「改更新器 / 调整更新逻辑 / 改更新服务」的诉求时**先停下**，不要直接动代码。
- 把「改哪里、为什么改、预期影响、如何回滚」整理清楚，主动找 owner 讨论并取得明确
  确认。
- 确认通过后再实现，并在 PR 说明里写明「更新器改动已与 owner 确认」。

## 为什么这么严

自动更新链路与普通功能不同：它决定用户机器上的客户端如何被替换。这里的回退难以
事后补救——

- 一个坏更新会推送给全体用户，可能导致更新失败、装到损坏版本，甚至更新器自身损坏后
  无法再自我修复。
- 更新行为发生在用户机器上、跨 Windows / macOS 两端，本地测试很难覆盖真实的
  安装—替换—重启全过程。
- 影响面是“全体已安装用户”，不是单次会话，出问题的代价远高于普通功能。

## 事实来源

| 内容 | 权威来源 |
|---|---|
| 独立更新器（Tauri） | `apps/desktop/cindy-updater/`（`src-tauri/` 为 Rust 实现） |
| Electron 侧更新服务 | `apps/desktop/src/main/updateService.ts` |

先读实际代码再决定实现；不要只凭文档或记忆猜测更新流程。

## Agent 入口

Agent 只能通过 `updateService.ts` 的 `applyConfirmedAppUpdateForAgent` 走同一条
check → download → relaunch 状态机，且必须先经宿主确认卡；不得给 Agent 新开下载、替换或重启
路径。产品规则见 [`../product-rules/agent-app-update.md`](../product-rules/agent-app-update.md)。

## Rosetta 下的 x64 包换装原生架构

应用更新只前进不后退，唯一例外由 `updateService.ts` 的 `appUpdateRelation` 统一判定：
darwin + x64 + `app.runningUnderARM64Translation` 的进程，经 `manifestService.fetchAppUpdateManifest`
读到不低于 x64 版本的同渠道 `manifest-darwin-arm64*.json` 时，同版本 arm64 hotfix 也视为可安装。
补丁在 `patch-info.json` 记 `targetArch: 'arm64'`，换装后进程已是 arm64，同版本补丁按已应用清理。
arm64 清单不写清单缓存、不通知监听者，引擎安装继续按进程架构取资产。macOS 执行器整包替换
`.app`，换架构不残留旧文件。Agent 更新查询保持严格版本比较。新增版本闸门须复用 `appUpdateRelation`，
不要另写同版本例外。

## Linux 自定义更新动作

发行版可在 Cindy 启动器环境中同时设置 `CINDY_LINUX_UPDATE_COMMAND` 和
`CINDY_LINUX_UPDATE_LAUNCHER`，把 Linux 手动更新交给系统包管理器。两项都必须是绝对、可执行文件路径；只配置一项、路径无效或不可执行时 fail closed，不回退到 `.deb` 安装。

旧 Cindy 进程退出后，更新脚本会再次校验暂存 `.deb` 的 SHA-256 和大小，然后以 argv（不经 shell 解析）调用自定义动作：

```text
<command> --version <version> --url <asset-url> --file <verified-deb> --sha256 <sha256> --size <bytes>
```

动作必须保持运行直到包管理器完成，成功返回 0，失败返回非零。它负责所需的交互授权；Cindy 不会替自定义动作提权。暂存文件位于用户可写目录；若动作要提权安装该文件，必须先复制到 root 所有的私有暂存区并再次核对大小与摘要，避免校验后文件被替换。完成后 Cindy 通过 `CINDY_LINUX_UPDATE_LAUNCHER` 指定的稳定启动入口重启，并只转发白名单图形参数和 password-store 参数。自定义动作不会进入启动或空闲无人值守更新，必须由用户触发。

未设置自定义动作时，Cindy 保持原有的用户目录安装和 Debian `.deb` 更新路径。

配置了自定义动作时，Cindy 在退出前还会检查脚本自己要用的命令（`stat`、`sha256sum`、`awk`、`setsid`、`nohup`）。缺少其中任何一个就在退出前拒绝这次更新并写到日志：脚本是在 Cindy 退出之后才校验暂存包并重启应用的，缺工具时失败会让用户只剩一个已停止的工作会话。

## Linux 无人值守安装

空闲自动安装与启动时安装只对不需要人输密码的安装开放（`supportsUnattendedAppUpdate`）：Cindy
标记的用户目录安装，或 polkit 已对当前用户免密放行 pkexec 的系统 `.deb`（`isLinuxPkexecPreauthorized`
用不带交互的 `pkcheck` 判定，云桌面镜像会给桌面用户加这条规则）。启动时另用
`canApplyUnattendedAppUpdateNow` 先核对与预检相同的条件，避免启动画面接受重启后才在预检失败。
其余系统 `.deb` 安装要 pkexec 密码，两条路径都返回 `interactive-auth`，设置页不显示开关。`executeRelaunch`
在退出前的严格预检对系统 `.deb` 还要求 `hasLinuxPkexec()`：缺 pkexec 时脚本只能拉起旧版本，曾让
没有 polkit 的云主机每次点更新都白白重启。预检失败记 `linux_installation_unsupported`，空闲与启动
路径见到该错误码不再重试，直到用户在提示里重新检查。

## Linux 更新后的自动重启

Linux 没有独立更新器，由 `updateScriptLinux.ts` 生成的脚本在旧进程退出后安装并拉起新版本。
重启参数只保留两类：`--password-store`，以及用户启动器带的图形后端开关（`--ozone-platform`
等，白名单见 `linuxRelaunchDisplayArgs`）。纯 Wayland 会话缺少 Ozone 开关时，Electron 在
建窗口前就退出；链接、任务参数和调试端口仍不带过去。新进程的 stdout／stderr 写入日志目录的
`cindy-relaunch.log`，每次拉起时清空；文件不可写时退回 `/dev/null`，不能挡住拉起。新进程要
连续存活 `verifyStableSeconds` 秒才记为 `PROCESS VERIFIED`；提前退出时，脚本把退出码和
输出末尾抄进 `cindy-update.log`。回归见 `updateScriptLinux.test.ts` 与
`linuxInstallation.test.ts`。

## 引擎二进制的后台下载

主程序的检查、下载、ready、自动重启、替换和回滚条件不依赖引擎下载。环境就绪后，
`agent-binaries/background-update.ts` 订阅现有更新检查取得的清单，在独立下载队列中缓存
引擎归档；不更改当前引擎路径，也不删除正在使用的版本。

下次启动仍由原安装器解压、校验安装与选定路径，优先消费已经校验的下载缓存。旧应用
更新器留下的无范围一次性标记不再强制联网升级；缓存未准备好时复用本地可用版本。
启动时运行环境缺失不再阻断本地功能：主界面就绪后，Claude Code / Codex 的首次安装
与修复复用现有清单订阅，Pi 复用既有恢复流程；后台不替换本次已经选定的运行环境。
发送前检查对三个 Agent 都会报告组件未就绪，并引导到「设置 → 关于」；该页联网检查版本时
发布的清单会立即触发补装，否则等下一次更新轮询（最长约 30 分钟）。
启动最多用 2.5 秒读取引擎清单，随后仅复用本地已验证版本或已下载且校验通过的归档。
清单不可达时，已安装的 Pi 同样可用，显式版本选择仍优先。
主界面的更新等待最多 3 秒，下载中途断网或失败也进入本地界面；已完成的更新仍走原重启提示，
超时后下载与安装状态由原更新服务继续管理，不把失败标作成功。
Linux 的可用系统/私有引擎也能消费缓存；只有目标版本确定更新时才采用，缓存不可用、
实际本地版本不低于目标或无法比较时继续使用原引擎，不由后台缓存降级。

设置中的 Claude Code/Codex 更新先调用本地 `update-harness-prepare`，复用后台缓存和锁，
完成后再确认重启及中断运行中的工作；失败可重试，离开设置后不弹出迟到的重启确认。
新入口重启时携带准备成功的原始目标版本，由宿主复核，不再写强制联网的 scoped 标记；
确认期间清单或缓存改变时，下次启动保留可用旧引擎，等待后台重试。旧的仅传 kind 的重启
调用仍写 scoped 修复标记，兼容原入口。
Pi 的显式版本选择沿用原内核管理器，不由后台更新覆盖。没有搬迁既有引擎目录、凭证
或设置，也没有修改 Tauri 更新器；旧客户端忽略新的下载缓存。

行为回归见 `factory-startup-update.test.ts`、`factory-dir-dist.test.ts`、`startup-policy.test.ts`、
`background-update.test.ts`、`manifestService.test.ts`、`updateService.test.ts` 及
`AboutSection.binaryVersions.test.tsx`；缓存生命周期见
[`credentials-and-local-storage.md`](credentials-and-local-storage.md)。

## Review 要点

1. 改动是否触及更新器或更新服务？触及就必须先有 owner 确认，PR 说明写明。
2. 是否在普通功能 PR 里“顺带”改了更新链路？高风险改动必须独立、显式、经确认。
3. Windows / macOS 两端的安装—替换—重启路径是否都评估到位？回滚方案是否清晰？

验证命令按 [`desktop-development.md`](desktop-development.md) 选择；更新链路的真实行为
无法靠单测完全覆盖，评估与实测结论必须如实记录。
