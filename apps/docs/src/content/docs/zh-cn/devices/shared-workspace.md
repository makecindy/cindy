---
title: "在共享设备上处理项目"
description: "从受邀账号选择共享目录和模型，了解权限、工作树与断线后的处理方式。"
sidebar:
  order: 4
sources:
  - "apps/desktop/src/renderer/features/device-link/DeviceSharePanel.tsx"
  - "apps/desktop/src/renderer/features/device-link/DeviceShareDraft.tsx"
  - "apps/desktop/src/main/device-link/deviceShareSessionCore.ts"
  - "apps/desktop/src/main/device-link/deviceShareWorkspaceCore.ts"
  - "apps/desktop/src/main/device-link/deviceShareCore.ts"
  - "apps/desktop/src/main/device-link/deviceShareContextCore.ts"
verified: 2026-12-31
verifiedRevision: cbc44ef16fc7d5065e58aca8c0c4bb69a6828cce
---

## 选择设备和目录

在电脑设置中打开「设备共享」。提供方点「邀请成员」，选择项目目录和权限上限，私下发送一次性链接。受邀方点「加入共享设备」并接受邀请。普通账号在另一台电脑登录后，可以点「刷新」查找已同步的共享。私有邀请需要原来的邀请身份。

新建任务时选择共享设备和项目目录。如果提供方支持，可以把路径改为该项目下的子目录。开启 Git worktree 时，子目录需要已提交到当前版本。发送前检查确认框中的设备、目录和权限。侧栏显示设备名和远程路径，长路径会省略中间部分。

## 选择模型并确认操作

可以选择本机模型。支持工程上下文的共享设备还可以搭配同账号另一台电脑上的 Pi 或 Claude Code。文件、命令输出和项目说明会发送给所选模型。任务可以读取选定项目内的 AGENTS.md、CLAUDE.md 和 .agents/skills 下的说明文件。不会自动执行说明中的脚本。

只读模式下不能写入或执行命令。需要确认时由受邀方确认。Windows 和 macOS 的两种可执行模式都可能影响目录外的文件，只应授权给完全信任的人。

共享命令遵循提供方电脑的资源占用设置。达到上限时，命令不会启动，结果中会注明，可以稍后再运行。

## 断线或切换账号

提供方切换账号后，先等原账号恢复在线，再检查工作区和上次操作结果。提交、发布等操作可能已经生效，不要直接重试。原会话所在电脑离线时，新电脑不能直接接续该会话。

删除任务或撤销授权时，Cindy 会尝试移除干净的托管工作树并保留分支。如果任务已在 Windows 或 macOS 上启动过命令，Cindy 会保留工作树，因为命令退出后仍可能有子进程在使用它。清理前，请在提供方电脑确认相关进程已结束，并核对未保存的改动。离线时请等设备重新上线后再检查。
