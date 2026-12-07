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
  - "apps/desktop/src/main/input-handoff/stepExtractor.ts"
  - "apps/desktop/src/main/remote-desktop-viewer/windows.ts"
  - "docs/faq.md"
verified: 2026-12-02
verifiedRevision: 61d72d02296c6431f4d56a21b88f98e76ebb6292
---

1. 先完成[手机连接电脑](/docs/zh-cn/devices/mobile/)，确认手机能打开这台电脑上的任务。
2. 在被控制的电脑上打开 **设置 → 远程连接**，开启 **允许远程桌面**。在 Mac 上，按引导在系统设置中授予屏幕录制与辅助功能权限。
3. 在手机或另一台电脑的设备列表中选中这台电脑，打开 **远程桌面**。能看到画面后，试着滚动一个窗口来确认输入权限。
4. 用完后点 **断开连接**。如需撤销访问权限，在被控电脑上打开 **设置 → 远程连接 → 我的设备**，找到刚才用来连接的手机或电脑，在它的 **它可以** 一栏关闭 **控制本机**。

能查看任务但看不到画面时，回到被控电脑检查远程桌面开关和屏幕权限。能看见但无法点击时，先检查输入权限。

## 在另一台电脑上处理登录代输入

如果卡片列出用户名和密码，可以直接填写。如果卡片显示窗口截图，可在提供实时画面入口时打开画面，点击目标输入框，使用自己电脑上的粘贴快捷键输入纯文本。单窗口画面会把文字送到该窗口，不会同步对方电脑的剪贴板。
