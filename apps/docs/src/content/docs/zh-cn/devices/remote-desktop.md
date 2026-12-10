---
title: "查看和控制电脑屏幕"
description: "为远程桌面开启屏幕和输入权限，并从手机连接。"
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/components/settings/RemoteControlSection.tsx"
  - "apps/desktop/src/renderer/components/settings/MyDevicesPanel.tsx"
  - "apps/desktop/src/renderer/features/remote-desktop/RemoteDesktopViewerWindow.tsx"
  - "apps/desktop/src/main/remote-desktop/privacyScreen.ts"
  - "docs/faq.md"
  - "apps/desktop/src/renderer/features/input-handoff/InputHandoffCard.tsx"
  - "apps/mobile/src/inputHandoff/InputHandoffCard.tsx"
  - "packages/device-link/src/pluginOauthAuthentication.ts"
verified: 2026-12-10
verifiedRevision: 2b6e7c6627104f0d808eb9365a2b33a991c2b9c1
---

1. 先完成[手机连接电脑](/docs/zh-cn/devices/mobile/)，确认手机能打开这台电脑上的任务。
2. 在被控制的电脑上打开 **设置 → 远程连接**，开启 **允许远程桌面**。在 Mac 上，按引导在系统设置中授予屏幕录制与辅助功能权限。
3. 在手机或另一台电脑的设备列表中选中这台电脑，打开 **远程桌面**。能看到画面后，试着滚动一个窗口来确认输入权限。
4. 用完后点 **断开连接**。如需撤销访问权限，在被控电脑上打开 **设置 → 远程连接 → 我的设备**，找到刚才用来连接的手机或电脑，在它的 **它可以** 一栏关闭 **控制本机**。

能查看任务但看不到画面时，回到被控电脑检查远程桌面开关和屏幕权限。能看见但无法点击时，先检查输入权限。

如果安全输入卡片提示两台设备的时间不一致，在两台设备上开启自动设置系统时间，再重试输入。用于提交输入的手机或电脑也应保持 Cindy 为最新版本。
