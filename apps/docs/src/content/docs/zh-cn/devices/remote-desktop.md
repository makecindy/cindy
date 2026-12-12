---
title: "查看和控制电脑屏幕"
description: "为远程桌面开启屏幕和输入权限，并从手机连接。"
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/components/settings/RemoteControlSection.tsx"
  - "apps/desktop/src/renderer/components/settings/MyDevicesPanel.tsx"
  - "apps/desktop/src/renderer/features/remote-desktop/RemoteDesktopViewerWindow.tsx"
  - "apps/desktop/src/renderer/features/remote-desktop/viewerController.ts"
  - "apps/desktop/native/remote-desktop/macos-input.swift"
  - "apps/mobile/src/remote-desktop/RemoteDesktopControls.tsx"
  - "apps/mobile/src/remote-desktop/RemoteDesktopScreen.tsx"
  - "apps/desktop/src/main/remote-desktop/privacyScreen.ts"
  - "docs/faq.md"
verified: 2026-12-12
verifiedRevision: e69f836ab652d36e0ba97b17051caaf2cbbf66df
---

1. 先完成[手机连接电脑](/docs/zh-cn/devices/mobile/)，确认手机能打开这台电脑上的任务。
2. 在被控制的电脑上打开 **设置 → 远程连接**，开启 **允许远程桌面**。在 Mac 上，按引导在系统设置中授予屏幕录制与辅助功能权限。
3. 在手机或另一台电脑的设备列表中选中这台电脑，打开 **远程桌面**。能看到画面后，试着滚动一个窗口来确认输入权限。
4. 用完后点 **断开连接**。如需撤销访问权限，在被控电脑上打开 **设置 → 远程连接 → 我的设备**，找到刚才用来连接的手机或电脑，在它的 **它可以** 一栏关闭 **控制本机**。

能查看任务但看不到画面时，回到被控电脑检查远程桌面开关和屏幕权限。能看见但无法点击时，先检查输入权限。

## 在多屏 Mac 上找不到刚打开的窗口

远程控制 Mac 时，点击程序坞里的应用、在远端按 ⌘ Tab 切换应用，或在访达里双击文件，窗口可能出现在另一块屏幕上。识别到窗口后，远程画面默认会切到那块屏幕，Mac 上的窗口留在原位。仅查看时不会自动切屏。

在电脑端打开 **影音**，在手机端打开 **操作 → 显示**：

- 想停留在一块屏幕上，在 **显示器** 中手动切换到那块屏幕。手动切换会暂停跟随，要恢复时打开 **自动跟随窗口切屏**。
- 如果画面没有跟着切换，可以点窗口位置提示中的 **切换过去**，或在 **显示器** 中直接选择目标屏幕。
- 想把窗口本身移到正在看的屏幕上，选择 **将当前窗口移到此屏幕**。这会改变 Mac 上的窗口位置。全屏窗口无法移动时，改用切换显示器。
