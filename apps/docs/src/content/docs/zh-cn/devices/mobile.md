---
title: "用手机连接电脑"
description: "扫码登录，在手机上找到电脑并继续任务。"
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/sidebar/MobileDownloadDialog.tsx"
  - "apps/desktop/src/renderer/components/sidebar/useQrLoginHandoff.ts"
  - "apps/desktop/src/renderer/components/settings/RemoteControlSection.tsx"
  - "apps/desktop/src/renderer/components/settings/UserProfileCard.tsx"
  - "apps/mobile/app/(auth)/login.tsx"
  - "apps/mobile/app/qr-scan.tsx"
  - "apps/mobile/src/auth/**"
  - "apps/mobile/src/device-link/DeviceIconEditorSheet.tsx"
  - "apps/mobile/src/session/HomeSurface.tsx"
  - "apps/mobile/src/session/swipeRowRegistry.ts"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

1. 在电脑上登录 Cindy。打开 **设置** → **通用**，点账号卡片右侧的二维码图标 **我的二维码**，打开 **远程控制 Cindy**。
2. 在手机上安装与电脑同一版本的 Cindy。电脑显示「用 Cindy App 扫码」时，在手机 Cindy 的登录页点 **继续** 下方的 **扫码登录**，扫描电脑上的二维码，再在电脑上核对设备名称并点 **允许**。码过期可点 **刷新**。如果显示的是下载码，安装后在手机上登录和电脑相同的账号。
3. 在电脑弹窗底部查看 **允许同账号设备控制本机**。如果显示 **去开启**，点击进入远程连接设置，启用该权限。
4. 保持电脑在线、Cindy 运行。在手机的设备列表选这台电脑，打开一个已有任务，发一条消息。电脑端同一任务中出现这条消息，即已连通。

手机找不到电脑时，先比对两端的账号、国际版或中国版，再检查电脑是否休眠。想看见电脑屏幕？继续[开启远程桌面](/docs/zh-cn/devices/remote-desktop/)。

在手机任务列表顶部点设备名称，可以切换查看范围。当前设备旁显示勾，其他设备显示各自的图标。要换图标，打开菜单底部的 **管理设备**，选择电脑，点 **编辑图标**。可以选预设、从相册选图，或恢复自动识别。修改保存在这部手机的当前账号下。

在手机任务列表长按一个任务，点 **复制任务链接**，即可把这个任务的链接粘贴到需要的位置。
