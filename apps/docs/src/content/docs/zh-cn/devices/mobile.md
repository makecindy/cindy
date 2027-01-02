---
title: "用手机连接电脑"
description: "扫码登录，在手机上找到电脑并继续任务。"
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/settings/RelayServicePanel.tsx"
  - "apps/desktop/src/main/device-link/selfHostedRelayRuntime.ts"
  - "apps/harmony/entry/src/main/ets/pages/SettingsPage.ets"
  - "apps/harmony/entry/src/main/ets/pages/TaskContent.ets"
  - "apps/harmony/entry/src/main/ets/services/homeManagement.js"
  - "apps/harmony/entry/src/main/ets/services/nativeEntry.js"
  - "apps/harmony/entry/src/main/ets/services/workspace.js"
  - "apps/desktop/src/renderer/components/sidebar/MobileDownloadDialog.tsx"
  - "apps/desktop/src/renderer/components/sidebar/useQrLoginHandoff.ts"
  - "apps/desktop/src/renderer/components/settings/RemoteControlSection.tsx"
  - "apps/desktop/src/renderer/components/settings/UserProfileCard.tsx"
  - "apps/desktop/src/main/remote-desktop/windowsEditable.ts"
  - "apps/desktop/native/remote-desktop/windows-input/src/editable.rs"
  - "apps/mobile/app/(auth)/login.tsx"
  - "apps/mobile/app/qr-scan.tsx"
  - "apps/mobile/app/sessions/[sessionId].tsx"
  - "apps/mobile/src/auth/**"
  - "apps/mobile/src/device-link/DeviceIconEditorSheet.tsx"
  - "apps/mobile/src/remote-terminal/**"
  - "apps/mobile/src/remote-desktop/RemoteDesktopScreen.tsx"
  - "apps/mobile/src/remote-desktop/RemoteDesktopChrome.tsx"
  - "apps/mobile/src/remote-desktop/RemoteDesktopChrome.ios.tsx"
  - "apps/mobile/src/session/agentErrorI18n.ts"
  - "apps/mobile/src/session/HomeSurface.tsx"
  - "apps/mobile/src/session/BotGroupMessageAttachments.tsx"
  - "apps/mobile/src/session/BotGroupChatScreen.tsx"
  - "apps/mobile/src/session/BotGroupComposer.tsx"
  - "apps/mobile/src/session/PendingSendBubble.tsx"
  - "apps/mobile/src/session/OutboxUploadStatus.tsx"
  - "apps/mobile/src/session/outboxUploadProgress.ts"
  - "apps/mobile/src/session/confirmCancelUpload.ts"
  - "apps/mobile/src/chat/chatServerUpload.ts"
  - "apps/mobile/src/session/DeliveredFiles.tsx"
  - "apps/mobile/src/session/ShareSelectionBar.tsx"
  - "apps/mobile/src/session/conversationShareMarkdown.ts"
  - "apps/mobile/src/session/conversationShareMarkdownFile.ts"
  - "apps/mobile/src/session/shareDeliveredFiles.ts"
  - "apps/mobile/src/session/RemoteAttachmentPreview.tsx"
  - "apps/mobile/src/session/ImageLightbox.tsx"
  - "apps/mobile/src/session/PreviewChrome.tsx"
  - "apps/mobile/src/session/InlineVideoPlayer.tsx"
  - "apps/mobile/src/session/VideoDownloadButton.tsx"
  - "apps/mobile/src/device-link/peerVideoQuality.ts"
  - "apps/desktop/src/main/device-link/mobileVideoPreview.ts"
  - "apps/mobile/src/device-link/videoRangeCache.ts"
  - "apps/mobile/src/plugins/PluginWebPreview.tsx"
  - "apps/mobile/src/plugins/pluginLocalPreview.ts"
  - "apps/mobile/src/plugins/tapTapPlayPreview.ts"
  - "apps/mobile/src/session/ComposerAttachmentTray.tsx"
  - "apps/mobile/src/session/mobileLocalAttachmentUpload.ts"
  - "apps/mobile/src/session/useMobileLocalAttachments.ts"
  - "apps/mobile/src/session/ComposerPrButton.tsx"
  - "apps/mobile/src/session/PromptRecommendation.tsx"
  - "apps/mobile/src/session/usePromptRecommendationVisibility.ts"
  - "apps/mobile/plugins/with-carplay.js"
  - "apps/mobile/modules/cindy-carplay/**"
  - "apps/mobile/src/carplay/**"
  - "apps/mobile/src/voice-call/MobileVoiceCallHost.tsx"
  - "apps/mobile/plugins/watch-voice/**"
  - "apps/mobile/src/watch-voice/**"
verified: 2026-12-28
verifiedRevision: f07d532fa5db625f0e476bc412c5e27f5007cd75
---

1. 在电脑上登录 Cindy。打开 **设置** → **通用**，点账号卡片右侧的二维码图标 **我的二维码**，打开 **远程控制 Cindy**。
2. 在手机上安装与电脑同一版本的 Cindy。电脑显示「用 Cindy App 扫码」时，在手机 Cindy 的登录页点 **继续** 下方的 **扫码登录**，扫描电脑上的二维码，再在电脑上核对设备名称并点 **允许**。手机已登录时，用系统相机扫码或点开登录链接会先询问是否切换账号。码过期可点 **刷新**。如果显示的是下载码，安装后在手机上登录和电脑相同的账号。
3. 在电脑弹窗底部查看 **允许同账号设备控制本机**。如果显示 **去开启**，点击进入远程连接设置，启用该权限。
4. 保持电脑在线、Cindy 运行。在手机的设备列表选这台电脑，打开一个已有任务，发一条消息。电脑端同一任务中出现这条消息，即已连通。

手机找不到电脑时，先比对两端的账号、国际版或中国版，再检查电脑是否休眠。想看见电脑屏幕？继续[开启远程桌面](/docs/zh-cn/devices/remote-desktop/)。

用手机控制 Windows 电脑时，轻点普通输入框，Cindy 识别到它可以编辑后会自动打开键盘面板。如果点的是密码框，或键盘没有出现，先确认光标在要输入的位置，再点远程桌面工具栏的键盘图标。

在手机任务列表顶部点设备名称，可以切换查看范围。当前设备旁显示勾，其他设备显示各自的图标。要换图标，打开菜单底部的 **管理设备**，选择电脑，点 **编辑图标**。可以选预设、从相册选图，或恢复自动识别。修改保存在这部手机的当前账号下。

## 在远程终端粘贴多行文字

在手机远程终端的快捷键栏点「粘贴」。如果终端已开启多行粘贴保护，文字会先放进输入行。否则，手机会先显示待发送的内容。点「取消」可保留原来的输入，点「发送」后命令可能立即执行。

## Codex 反复压缩上下文后停止了怎么办

点 **错误详情** 查看 Codex 上报的输入量。这个数字不能说明外部操作是否已提交。继续前先检查原任务的排队消息和最后一个有回执的步骤。如果任务涉及下单或付款，先到对应服务查看记录。状态不明时不要重复提交。

## 在 CarPlay 上继续语音对话

此功能需要 iOS 26.4 或更新版本、支持 CarPlay 的车辆和已启用该功能的 Cindy 版本。出发前，请在 iPhone 登录、连接电脑、允许麦克风访问，并试着与伙伴通话。

- 在车上打开 Cindy，点语音按钮开始连续对话。Cindy 会用语音回答。要换伙伴，先挂断，再点 **伙伴** 选择。
- 点 **最近会话**，选一条任务或会话。如果看到 **继续聊**，点按即可回到原电脑上的原会话。部分任务只支持播报。任务结束后，点 **听结论** 可收听一句简短回复，麦克风保持关闭。
- 车屏不显示对话正文，也不能批准操作。如果需要确认发邮件、付款或删除等操作，请在安全停车后用 iPhone 查看。乘客也能听见播报，请留意隐私。
- 离开 Cindy 车载页面或断开 CarPlay 会结束从车屏发起的通话和播报，返回时需要重新点按。

## 在 iPhone 上继续对话

回复结束后，如果输入框上方出现 ↘，点旁边的文字就能把整条建议填入输入框。长建议只预览一行，点开后可以修改，点发送才会发出。

有草稿时，建议会暂时隐藏。清空草稿并收起键盘后，原建议会再次出现。想跳过这条建议，在文字上向左或向右滑动即可。本轮再打开输入框时，它会保持隐藏。

如果任务关联了拉取请求（PR），点输入框上方的圆环可以查看列表，再点其中一项查看详情。圆环里的红叉表示检查失败。

## 在鸿蒙手机上接收任务和聊天通知

:::cn
在支持华为推送的国内版 Cindy 中，打开 **设置 → 通知 → 任务和聊天通知**，允许系统通知。开关下方会显示当前可用的通知类型。如果只有一类可用，另一类消息仍可打开应用查看。要隐藏消息正文，关闭 **显示消息内容预览**。

点任务通知回到任务，需要审批时请在应用里查看请求再决定。点聊天通知打开对应的群聊、话题或伙伴会话。如果提示账号不匹配，先切回收到通知的账号。若系统通知已关闭，请点 **系统通知设置**，在系统中允许通知后回到 Cindy 再开启。
:::

## 在手机上试玩电脑里的游戏

保持电脑在线，在手机上打开对应任务，点 TapTap Play 预览卡片上的 **在手机上试玩**。如果游戏使用沉浸式预览，加载时会显示游戏名，有封面时还会显示封面。网速慢时会一直下载，游戏名下面显示已下载的大小和速度；连接中断后恢复，会接着下载。

支持演示的游戏会自动开始演示。点画面或 **开玩** 接手，游玩时点顶部 **推荐** 就能回到演示。没有演示的游戏从封面开始，点 **开玩** 进入游戏。

想回对话里说句话，点右上角的向下箭头收起游戏。游戏会暂停，输入框上方出现 **继续玩**，发完消息点它就回到刚才的画面；不玩了就点旁边的 **×** 结束。联机房间收起后仍会继续。离开这个任务、切到别的 App 太久，或手机系统回收了游戏页面时，再打开会重新开始。

随时点左上角 **×** 返回 Cindy 卡片。电脑上的代码改好后，在演示页点游戏名打开详情，再点 **重新加载网页**。

预览只使用当前作品，点赞和关注不会同步到线上。无法加载 TapTap Play 界面时，手机会直接打开游戏，左上角 **×** 仍可返回卡片，右上角可刷新。

## 给任务添加大视频

在 Android 手机或 iPhone 上打开电脑里的任务。点输入框旁的 **＋**，选择**文件**，再选视频。准备期间可以继续输入。卡片在准备时显示的百分比表示已校验的文件比例。开始上传后，有传输进度时会另显示上传百分比。

如果连续 30 秒没有进度更新，卡片会提示你继续等待。也可以在 **×** 可用时点它取消这份附件，输入的文字会保留。进度恢复后，提示会自动消失。

## 取消正在上传的消息

发送单个附件后，消息下方会显示已传大小和总大小。即使消息还在等前一条发出，附件也可能已经开始上传。你可以同时查看进度和排队原因。收到第一条进度前，会显示等待上传或准备中。连续 30 秒没有新进度时，手机会保留上次的读数并提示**等待进度更新**。重新上传时读数会重新开始。传完后还要等消息发送成功。

在 iPhone 或 Android 手机上，普通任务里可取消的上传消息下方会显示**取消**。群聊或私聊里，点该条消息下方的**取消发送**。如果还想单独发出说明文字，选**复制文字并取消**，然后把文字粘贴回输入框，检查后再发送。如果复制失败，手机不会取消发送。取消前后，留意后面是否还有排队的消息，它们可能接着发出。

直连聊天服务的群聊和私聊里，单个附件上限为 100 MB。看到超限提示后，移除附件就能继续编辑原来的文字。发往电脑的普通任务使用不同的传输方式，大小限制也可能不同。

看到**发送结果未确认**时，先在对端核对历史，避免重复发送。如果聊天消息已标为**已发送**，点**隐藏本机占位**只会移除这台手机上的临时显示，聊天记录仍然保留。

## 连续查看图片、视频和文稿

点开消息或输入框中的附件。视频在消息里播放时，点下方的**打开预览**。如果顶部显示页码，向左滑看下一项，向右滑回上一项，也可以点文件名两侧的箭头。轻点画面可以重新显示隐藏的操作栏。

放大图片后，拖动会平移图片。先缩回整张图片或退出标注，再滑动翻页。查看 PDF 或 3D 模型时，可以在顶部文件名上左右滑动，保留文档和模型本身的拖动操作。

用 iPhone 在消息里播放 Mac 上的视频时，如果网络较慢，部分 MP4 会先用较小的文件播放。要看原画，点视频下方的**当前为流畅预览，播放原画**。切换后会从头加载，可能需要多等一会儿。要保存原片，直接点**下载视频**，无需先切换画质。

在预览里看视频时，横竖屏切换会保留播放位置。再打开电脑上的同一段视频时，手机会尽量复用已缓存的内容。电脑仍需在线，以便核对文件版本和读取缺少的片段。

## 在手机上收取和分享文件

在普通任务或伙伴对话里说「把这几份 PDF 发给我」。文件卡片会列在回复下方。图片会带缩略图，多数视频会带封面。点文件名即可预览支持的格式。同组多份 PDF 可以左右滑动切换，放大后横拖可查看当前页的其他位置。

手机和电脑默认显示前五份文件，展开可查看其余文件。文件卡片直接引用原件，超过 100 MB 的视频也能列出来。能否传输或预览还取决于连接方式和设备支持的格式。

在同一台设备上，视频卡片和文件卡片会共用已缓存的原片。原件版本没变且缓存仍在时，完整看过的视频可以直接保存，已下载的视频也可以直接重播。只看了一部分时，支持分段读取的连接可以只补齐缺少的部分。

点文件右侧的分享按钮可单独保存或转发。Android 上文件右侧还会显示**保存到手机**按钮，点它后通过系统「另存为」选择保存位置，原文件名和扩展名会保留。可以连着点几个文件，手机会依次下载，每个文件各自显示进度。点进度环可取消这一个；再点一次，会接着已下载的部分继续。下载途中可以切到其他任务。

要一起保存，点**全部分享 / 保存**，等下载完成后，在系统菜单里选择保存位置或目标应用。如果按钮标有 **ZIP**，收到的是压缩包，解压后可取得每份原件。

如果下载失败，确认运行任务的电脑在线且原文件还在，再点分享按钮重试。伙伴对话里已同步到云端的附件，在电脑离线时也可以打开。

在任务里长按消息选择分享后，除了点**分享图片**生成长图，也可以点**分享文本**，把选中的消息生成 `.md` 文件并通过系统分享面板转发或保存。

## 在手机上保存群聊附件

点群消息里的文件卡片。遇到 Excel 工作簿等手机暂不支持预览的文件，点提示下方的**导出 / 分享**，再从系统菜单选择保存位置或用其他应用打开；Android 上也可以点**保存到手机**直接选择保存位置。可预览的 PDF、文本、网页和图片在查看页也能**保存到手机**。正文里的文件名可能只是普通文字。

如果下载失败，网络恢复后再点一次**导出 / 分享**。如果提示没有权限，请先确认当前账号仍能访问该群和附件。

## 在 Apple Watch 上派活

如果你的 iPhone 版本包含手表 App，先在 iPhone 登录并连上电脑。在配对的 Apple Watch 上打开 Cindy，点 **派个活**，听写一句话或选择快捷短语。确认文字和电脑后点 **发送**。你也可以把「给 Cindy 派个活」加入快捷指令。支持操作按钮的机型可以把它分配给操作按钮。

- 在 **等我回复**、**进行中**、**已完成** 里点任务看简短结论。长文点 **在手机上打开**。如果手机没有直接跳转，打开 iPhone 的多任务界面，点底部的 Cindy 接力入口。
- 点 **听写** 回复，或点 **继续**、**换个方案**。**停** 会请求停止正在运行的任务。只在看到已发送或已停止后，才算操作成功。
- 在通知里核对请求。普通单选题可直接点选，低风险的读取请求可以 **允许一次**。发邮件、付款、删除或提示在 iPhone 上查看时，请在手机打开任务，核对完整内容后处理。
- 打开 **电脑** 查看连接并切换目标。只有支持远程唤醒时才会显示 **唤醒**。离线时显示的可能是缓存，先检查手表网络，并在配对的 iPhone 上打开 Cindy 重新同步。
- 连接耳机后，可在任务详情朗读结果。在 **晨间简报** 中点 **加入健康数据**，按系统提示选择授权项目。拒绝授权仍能看任务数量。睡眠、静息心率和步数只在手表上显示。

## 用手机号登录 Linux Host

在与账号区域一致的 Host 上打开交互式终端，运行 `./cindy-host login --method=phone --no-open`。只有账号服务支持手机登录时才能使用。按提示输入手机号。如果需要人机验证，在手机浏览器打开终端显示的链接，完成后复制地址栏里的完整网址（包括 `#cindy-captcha=` 及其后内容），粘贴到终端的验证提示处。收到短信后输入验证码。输入不会显示，按 Ctrl+C 可取消。请勿分享验证网址或短信验证码。

运行 `./cindy-host serve`，在另一终端运行 `./cindy-host remote status`，需要开启远程控制时运行 `./cindy-host remote enable`。用 `./cindy-host stop` 停止后，以同一系统用户和配置目录再次运行 `./cindy-host serve`。在手机上登录同一账号，刷新电脑列表，选择这台 Host，发送一项简单任务并确认收到结果。

## 在已有 Device Link 中转旁接入 Agent-Net

如果外部 Caddy 已占用 80 和 443，在原部署电脑用原账号打开中转管理，在目标服务器行点 **导出 Agent-Net 初始化文件**。保存 `agent-net-bootstrap.json`。导出无需 SSH，不会重新部署。文件包含网络和设备标识，请只交给该中转的管理员。

让 Agent-Net 服务用 `--bootstrap agent-net-bootstrap.json` 读取文件，使用独立数据目录。在与 Caddy 共享的私有容器网络中，可用 `--host 0.0.0.0 --port 3348`，无需公开此端口。端口可自选，两处须一致。将示例中的域名和服务名替换为实际值，保留原 Device Link 上游及其他路由。用 `handle` 保留完整路径，Caddy 会转发 WebSocket 升级请求。

```caddyfile
relay.example.com {
    handle /api/agent-net/* {
        reverse_proxy agent-net:3348
    }
    handle {
        reverse_proxy device-link:47820
    }
}
```

先确认原设备仍能通过 Device Link 通信。用已授权的客户端连接该中转并刷新设备列表，检查 `/api/agent-net/directory` 返回 200 且设备正确，`/api/agent-net/ws` 返回 101，随后在两台设备间发送任务。再用原 Device Link 客户端确认任务仍能送达。
