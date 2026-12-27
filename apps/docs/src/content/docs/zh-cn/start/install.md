---
title: "安装和更新 Cindy"
description: "选择对应系统和芯片的安装包，并完成第一次启动。"
sidebar:
  order: 1
sources:
  - "apps/desktop/src/main/agent-binaries/windows-local.ts"
  - "apps/desktop/src/renderer/components/settings/AboutSection.tsx"
  - "apps/desktop/scripts/package-desktop.mjs"
  - "docs/linux.md"
  - "apps/desktop/src/renderer/components/sidebar/UpdateBanner.tsx"
verified: 2026-12-14
verifiedRevision: 7da23a485c10ef47748974dafb55ed8a0e580470
---

打开与你账号所在版本对应的官网，进入下载页。在同一台电脑和手机上使用同一版本，后续就能用同一账号连接。

:::global
[打开国际版下载页](https://cindy.app/download)
:::

:::cn
[打开中国版下载页](https://cindy.cn/download)
:::

1. **Mac**：在苹果菜单打开「关于本机」。芯片为 Apple M 系列时下载 Apple 芯片版，处理器为 Intel 时下载 Intel 版。打开 DMG，将 Cindy 拖进「应用程序」，从那里启动。
2. **Windows**：下载 Windows x64 安装程序，运行 Setup.exe，完成后从开始菜单打开 Cindy。
3. **Linux**：Ubuntu 用户下载对应架构的 .deb，使用系统安装程序安装。Arch / Omarchy / Fedora 用户在下载页的 Linux 栏复制用户安装命令，在日常桌面账号下运行。[Linux 更新与排障](/docs/zh-cn/start/linux/)

看到登录页就可以[开始第一个任务](/docs/zh-cn/start/first-task/)。以后可在 **设置 → 关于** 检查更新。有任务在运行时，等它完成再重启。

Windows 首次准备时或在**设置 → 关于**中，可以分别为 Claude Code 和 Codex 选择可信的本机 .exe。Cindy 会运行 `--version` 检查兼容性。在设置中修改后请重启。使用本机版本的引擎不会再由 Cindy 下载。文件变更或丢失后，请重新选择或恢复托管版本。
