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
  - "apps/mobile/app/settings/appearance.tsx"
  - "apps/mobile/src/session/ChatSnow.tsx"
  - "apps/mobile/app/sessions/new.tsx"
  - "apps/mobile/app/sessions/[sessionId].tsx"
  - "apps/mobile/src/session/BotGroupChatScreen.tsx"
  - "apps/mobile/src/auth/**"
  - "apps/mobile/src/device-link/DeviceIconEditorSheet.tsx"
  - "apps/mobile/src/session/HomeSurface.tsx"
  - "apps/mobile/src/session/ComposerPrButton.tsx"
  - "apps/mobile/src/session/PromptRecommendation.tsx"
  - "apps/mobile/src/session/usePromptRecommendationVisibility.ts"
  - "apps/mobile/plugins/watch-voice/**"
  - "apps/mobile/src/watch-voice/**"
  - "apps/mobile/plugins/with-carplay.js"
  - "apps/mobile/modules/cindy-carplay/**"
  - "apps/mobile/src/carplay/**"
  - "apps/mobile/src/voice-call/MobileVoiceCallHost.tsx"
verified: 2026-12-16
verifiedRevision: a190c9e8008363ca26236010e6a0506337e42e11
---

1. 在电脑上登录 Cindy。打开 **设置** → **通用**，点账号卡片右侧的二维码图标 **我的二维码**，打开 **远程控制 Cindy**。
2. 在手机上安装与电脑同一版本的 Cindy。电脑显示「用 Cindy App 扫码」时，在手机 Cindy 的登录页点 **继续** 下方的 **扫码登录**，扫描电脑上的二维码，再在电脑上核对设备名称并点 **允许**。码过期可点 **刷新**。如果显示的是下载码，安装后在手机上登录和电脑相同的账号。
3. 在电脑弹窗底部查看 **允许同账号设备控制本机**。如果显示 **去开启**，点击进入远程连接设置，启用该权限。
4. 保持电脑在线、Cindy 运行。在手机的设备列表选这台电脑，打开一个已有任务，发一条消息。电脑端同一任务中出现这条消息，即已连通。

手机找不到电脑时，先比对两端的账号、国际版或中国版，再检查电脑是否休眠。想看见电脑屏幕？继续[开启远程桌面](/docs/zh-cn/devices/remote-desktop/)。

在手机任务列表顶部点设备名称，可以切换查看范围。当前设备旁显示勾，其他设备显示各自的图标。要换图标，打开菜单底部的 **管理设备**，选择电脑，点 **编辑图标**。可以选预设、从相册选图，或恢复自动识别。修改保存在这部手机的当前账号下。

## 在 iPhone 上继续对话

回复结束后，如果输入框上方出现 ↘，点旁边的文字就能把整条建议填入输入框。长建议只预览一行，点开后可以修改，点发送才会发出。

有草稿时，建议会暂时隐藏。清空草稿并收起键盘后，原建议会再次出现。想跳过这条建议，在文字上向左或向右滑动即可。本轮再打开输入框时，它会保持隐藏。

如果任务关联了拉取请求（PR），点输入框上方的圆环可以查看列表，再点其中一项查看详情。圆环里的红叉表示检查失败。

## iPhone 和 iPad 的 12 月对话飘雪

每年按设备本地时间，12 月默认在新建任务、单聊和群聊的对话区飘雪。输入框和独立的「＋」按钮上沿会有积雪。开启 iOS 的「减弱动态效果」后，只显示静态积雪。其他月份自动停止这两种效果。

在 **设置** → **外观** 关闭 **对话飘雪**，这台设备会记住选择，重启和次年 12 月也会保持关闭。重新打开后，仅在 12 月生效。

## 在 Apple Watch 上派活

如果你的 iPhone 版本包含手表 App，先在 iPhone 登录并连上电脑。在配对的 Apple Watch 上打开 Cindy，点 **派个活**，听写一句话或选择快捷短语。确认文字和电脑后点 **发送**。你也可以把「给 Cindy 派个活」加入快捷指令。支持操作按钮的机型可以把它分配给操作按钮。

- 在 **等我回复**、**进行中**、**已完成** 里点任务看简短结论。长文点 **在手机上打开**。如果手机没有直接跳转，打开 iPhone 的多任务界面，点底部的 Cindy 接力入口。
- 点 **听写** 回复，或点 **继续**、**换个方案**。**停** 会请求停止正在运行的任务。只在看到已发送或已停止后，才算操作成功。
- 在通知里核对请求。普通单选题可直接点选，低风险的读取请求可以 **允许一次**。发邮件、付款、删除或提示在 iPhone 上查看时，请在手机打开任务，核对完整内容后处理。
- 打开 **电脑** 查看连接并切换目标。只有支持远程唤醒时才会显示 **唤醒**。离线时显示的可能是缓存，先检查手表网络，并在配对的 iPhone 上打开 Cindy 重新同步。
- 连接耳机后，可在任务详情朗读结果。在 **晨间简报** 中点 **加入健康数据**，按系统提示选择授权项目。拒绝授权仍能看任务数量。睡眠、静息心率和步数只在手表上显示。

## 在 CarPlay 上继续语音对话

此功能需要 iOS 26.4 或更新版本、支持 CarPlay 的车辆和已启用该功能的 Cindy 版本。出发前，请在 iPhone 登录、连接电脑、允许麦克风访问，并试着与伙伴通话。

- 在车上打开 Cindy，点语音按钮开始连续对话。Cindy 会用语音回答。要换伙伴，先挂断，再点 **伙伴** 选择。
- 点 **最近会话**，选一条任务或会话。如果看到 **继续聊**，点按即可回到原电脑上的原会话。部分任务只支持播报。任务结束后，点 **听结论** 可收听一句简短回复，麦克风保持关闭。
- 车屏不显示对话正文，也不能批准操作。如果需要确认发邮件、付款或删除等操作，请在安全停车后用 iPhone 查看。乘客也能听见播报，请留意隐私。
- 离开 Cindy 车载页面或断开 CarPlay 会结束从车屏发起的通话和播报，返回时需要重新点按。
