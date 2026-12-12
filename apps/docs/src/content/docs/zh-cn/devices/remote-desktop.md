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
  - "apps/mobile/src/remote-desktop/RemoteDesktopControls.tsx"
  - "apps/mobile/src/remote-desktop/RemoteDesktopScreen.tsx"
  - "apps/mobile/src/remote-desktop/useRemotePeripherals.ts"
  - "packages/maker-shared/src/remote-desktop/viewerRuntime.js"
  - "docs/faq.md"
verified: 2026-12-12
verifiedRevision: 300628357d17c162752089fe7881d4721900620c
---

1. 先完成[手机连接电脑](/docs/zh-cn/devices/mobile/)，确认手机能打开这台电脑上的任务。
2. 在被控制的电脑上打开 **设置 → 远程连接**，开启 **允许远程桌面**。在 Mac 上，按引导在系统设置中授予屏幕录制与辅助功能权限。
3. 在手机或另一台电脑的设备列表中选中这台电脑，打开 **远程桌面**。能看到画面后，试着滚动一个窗口来确认输入权限。
4. 用完后点 **断开连接**。如需撤销访问权限，在被控电脑上打开 **设置 → 远程连接 → 我的设备**，找到刚才用来连接的手机或电脑，在它的 **它可以** 一栏关闭 **控制本机**。

能查看任务但看不到画面时，回到被控电脑检查远程桌面开关和屏幕权限。能看见但无法点击时，先检查输入权限。

## 在 Android 上使用外接键鼠

连接电脑后，打开 **操作 → 键盘与鼠标**。你可以为这台电脑设置滚动方向、触控板和滚轮灵敏度，也可以给鼠标侧键或键盘快捷键分配操作。

使用鼠标时，工具栏默认自动隐藏。把指针移到屏幕右侧或下方边缘，或用手指轻点屏幕，即可找回工具栏。工具栏隐藏时，第一次轻点只显示控件，再点一次才会点击电脑上的内容。

想看清画面细节时，用两指撑开放大，抬起一根手指，再用另一根手指平移画面。这样不会移动电脑上的鼠标指针。要拖动窗口或文件，先松开所有手指，再长按并拖动。

在分屏或小窗口里，如果侧边工具栏显示不全，可以上下滑动查看其余按钮。按 Android 返回键可逐级退出设置或收起键盘、窗口列表。

- 控制 Mac 时，可开启 **用左 Ctrl 代替 ⌘**。在终端中，右 Ctrl+C 仍可用来中断命令。
- 开启 **快捷键联动剪贴板** 后，复制快捷键会把电脑上选中的内容复制到 Android 设备，粘贴快捷键会把 Android 剪贴板的内容粘贴到电脑。此设置默认关闭。
- 按 Ctrl + Alt + ← 或 → 切换显示器。如果被控端支持跨屏拖动，按住鼠标左键再切屏，就能把窗口或文件拖到另一块显示器。使用临时分辨率时，请先松开左键再切屏。
