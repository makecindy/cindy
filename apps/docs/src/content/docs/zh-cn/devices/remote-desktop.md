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
  - "apps/desktop/src/renderer/components/settings/AwayFromComputerSection.tsx"
  - "apps/desktop/src/main/remote-desktop/awayGuardService.ts"
  - "apps/desktop/src/main/remote-desktop/externalRemoteDetector.ts"
  - "apps/desktop/src/main/remote-desktop/externalRemoteAssertions.ts"
  - "docs/faq.md"
verified: 2026-12-16
verifiedRevision: 1ff0cd6fa040db09ce504b5611b2334af0c905db
---

1. 先完成[手机连接电脑](/docs/zh-cn/devices/mobile/)，确认手机能打开这台电脑上的任务。
2. 在被控制的电脑上打开 **设置 → 远程连接**，开启 **允许远程桌面**。在 Mac 上，按引导在系统设置中授予屏幕录制与辅助功能权限。
3. 在手机或另一台电脑的设备列表中选中这台电脑，打开 **远程桌面**。能看到画面后，试着滚动一个窗口来确认输入权限。
4. 用完后点 **断开连接**。如需撤销访问权限，在被控电脑上打开 **设置 → 远程连接 → 我的设备**，找到刚才用来连接的手机或电脑，在它的 **它可以** 一栏关闭 **控制本机**。

能查看任务但看不到画面时，回到被控电脑检查远程桌面开关和屏幕权限。能看见但无法点击时，先检查输入权限。

## 在 Mac 上断开其他远程工具后打开隐私屏

如果你通过 Apple 屏幕共享、Apple Remote Desktop、RustDesk、网易 UU 远程或 Yosei 连接 Mac，可以让 Cindy 在断开后尝试遮住这台 Mac 的屏幕。此选项默认关闭，需在每台被控 Mac（macOS 14 或更高版本）上单独开启。

1. 在被控 Mac 上打开 **设置 → 通用 → 离开电脑时**，选择 **用隐私屏代替锁屏**。此模式会取代系统的自动熄屏和锁屏，让 AI 在屏幕被遮住后继续操作。
2. 按提示确认辅助功能权限，设置 **离开多久后打开隐私屏**，再开启 **外部远程控制断开后自动打开隐私屏**。
3. 从另一台设备连接再断开，观察被控 Mac 的屏幕。Cindy 一旦确认最后一个远程会话结束，就立即尝试打开隐私屏。本机键盘或鼠标操作不会取消遮屏。如果隐私屏启动失败，Cindy 会尝试锁定 Mac。

检测断开可能有延迟，期间桌面仍可能可见。若无法确认断开，Cindy 仍按你设置的闲置时间处理。隐私屏不能替代系统锁屏。如需确保 Mac 已锁定，请在断开前手动锁屏。

使用 UU 远程或 Yosei 时，Cindy 根据被控 Mac 上相应工具的显示器唤醒请求识别会话。Yosei 仅保持在线时不会触发遮屏。

如果断开后看到 macOS 锁屏界面，请检查 UU 远程的「结束远程自动锁屏」或 Yosei 的「会话结束后锁定」。远程工具先锁定 Mac 时，Cindy 会保留系统锁屏，不会自动解锁或再打开隐私屏。
