---
title: "查看和控制电脑屏幕"
description: "从手机或电脑控制另一台电脑，或从 Mac 发起任务，在 Windows 上构建和测试项目。"
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/components/settings/useRemoteDesktopSetting.ts"
  - "apps/remote-daemon/src/service/platformService.ts"
  - "apps/remote-daemon/native-windows/menu.rs"
  - "apps/desktop/src/main/remote-daemon-bridge/standby.ts"
  - "apps/desktop/src/main/remote-desktop-viewer/windows.ts"
  - "apps/desktop/src/main/remote-desktop-viewer/preferences.ts"
  - "apps/remote-daemon/src/service/windowsStandby.ts"
  - "apps/remote-daemon/src/service/macStandby.ts"
  - "apps/desktop/src/renderer/components/settings/RemoteDesktopPermissions.tsx"
  - "apps/desktop/src/shared/macControlPermission.ts"
  - "apps/desktop/src/renderer/features/remote-desktop/RemoteDesktopHost.tsx"
  - "apps/desktop/native/computer-permission-guide/macos-computer-permission-guide-helper.swift"
  - "apps/remote-daemon/src/service/windowsMediaRuntime.ts"
  - "apps/remote-daemon/src/service/windowsNodeRuntime.ts"
  - "apps/desktop/src/renderer/components/settings/RemoteControlSection.tsx"
  - "apps/desktop/src/renderer/components/settings/MyDevicesPanel.tsx"
  - "apps/desktop/src/renderer/components/settings/ComputerUseSection.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx"
  - "apps/desktop/src/renderer/components/new-chat/DeviceSwitcherPill.tsx"
  - "apps/desktop/src/renderer/hooks/useControllableDevices.ts"
  - "apps/desktop/src/renderer/features/remote-desktop/RemoteDesktopViewerWindow.tsx"
  - "apps/desktop/src/renderer/features/remote-desktop/viewerController.ts"
  - "packages/maker-shared/src/remote-desktop/viewerRuntime.js"
  - "apps/desktop/native/remote-desktop/macos-input.swift"
  - "apps/remote-daemon/src/platform/standbyClipboard.ts"
  - "apps/mobile/src/remote-desktop/RemoteDesktopControls.tsx"
  - "apps/mobile/src/remote-desktop/RemoteDesktopScreen.tsx"
  - "apps/desktop/src/main/remote-desktop/privacyScreen.ts"
  - "apps/desktop/src/main/device-link/keepAwakePowerMonitor.ts"
  - "apps/desktop/src/main/device-link/power-blocker.ts"
  - "apps/desktop/src/renderer/components/settings/AwayFromComputerSection.tsx"
  - "apps/remote-daemon/src/platform/windowsPrivacy.ts"
  - "apps/desktop/native/remote-desktop/windows-input/src/standby.rs"
  - "apps/desktop/src/main/remote-desktop/desktopFilesTransportCore.ts"
  - "apps/desktop/src/main/remote-desktop/desktopDropTargetCore.ts"
  - "apps/desktop/src/main/remote-desktop/desktopFileWindowCore.ts"
  - "apps/desktop/src/main/remote-desktop/fileClipboardCore.ts"
  - "packages/device-link/src/desktopFiles.ts"
  - "apps/desktop/src/main/remote-desktop/controller.ts"
  - "apps/desktop/src/main/remote-desktop/index.ts"
  - "apps/desktop/src/main/remote-desktop/awayGuardService.ts"
  - "apps/remote-daemon/src/platform/defaultAdapter.ts"
  - "packages/device-link/src/remoteDesktopViewerSession.ts"
  - "apps/desktop/src/renderer/components/chat/taskWebLink.ts"
  - "apps/desktop/src/main/loopback-tunnel/webGateway.ts"
  - "apps/desktop/src/main/loopback-tunnel/webTunnelTarget.ts"
  - "docs/faq.md"
verified: 2026-12-22
verifiedRevision: 85a43b3efb34e6d104a21ca736519569b772e2bb
---

要自己看屏幕、点击或输入，打开 **远程桌面**。要让 Cindy 在另一台电脑上构建项目、跑测试，直接在那台电脑上新建任务就行，远程桌面可以保持关闭。

## 从手机或电脑打开远程桌面

开启前，先确认哪些同账号设备可以控制本机。允许设备控制并开启远程桌面后，后台服务可以在退出 Cindy 后继续等待连接。Windows 会为当前用户注册登录时启动的计划任务。待命期间，只有建立远程桌面会话后才会共享屏幕。

1. 用手机时，先完成[手机连接电脑](/docs/zh-cn/devices/mobile/)。用另一台电脑时，在两台电脑上登录同一个账号，在被控电脑的 **设置 → 远程连接** 里开启 **允许同账号设备控制本机**。确认能打开目标电脑上的任务。
2. 在被控制的电脑上打开 **设置 → 远程连接**，开启 **允许远程桌面**。在 Mac 上，按引导授予屏幕录制和键鼠控制权限。
3. 在手机或另一台电脑的设备列表中选中这台电脑，打开 **远程桌面**。能看到画面后，试着滚动一个窗口来确认输入权限。
4. 用完后点 **断开连接**。如需撤销访问权限，在被控电脑上打开 **设置 → 远程连接 → 我的设备**，找到刚才用来连接的手机或电脑，在它的 **它可以** 一栏关闭 **控制本机**。

在被控 Mac 上，**Cindy 远程桌面** 是独立 App，与 Cindy 不共用权限。点缺少权限那一项旁的 **打开系统设置**，按浮窗里的 App 名称查找。录屏请选上方的 **录屏与系统录音**。

在 **macOS 27.3 及以后版本**，根据缺少的权限操作。

- 授予**屏幕录制**权限时，如果 App 已在列表里，打开它的开关。找不到时，点录屏列表下方的 **＋**，把浮窗里的 App 拖到弹出的文件选择窗口。核对选中的 App，点 **打开**，按系统提示授权。
- 授予**键鼠控制**权限时，打开「系统与App保护覆盖」，点列表下方的 **＋**，把浮窗里的 App 拖到弹出的文件选择窗口，再点 **添加**。已在列表里时，点 App 右侧的 **ⓘ** 查看权限。远程键鼠需要控制整台 Mac，只允许部分 App 时无法操作。请先核对访问范围，再决定是否允许。

在 **macOS 27.2 及以前版本**，找到录屏或辅助功能列表中的 App，打开它旁边的开关。如果列表里没有这个 App，把浮窗里高亮的应用卡片拖入列表，再按提示授权。

如果拖动没有反应，点浮窗上的 **复制 App 路径**，用列表下方的 **＋** 打开文件选择窗口。按 **⇧⌘G**，粘贴路径并按回车，核对后点 **打开** 或 **添加**。Cindy 会自动检测授权状态。如果 macOS 提示重新打开 App，请按提示操作。

能查看任务但看不到画面时，回到被控电脑检查远程桌面开关和屏幕权限。能看见但无法点击时，先检查输入权限。

从另一台电脑查看时，出现 **正在重新连接** 提示后，窗口可能仍显示断线前的画面。此时点击和键盘输入暂停，等连接恢复后再操作。如果被控端结束连接、长时间无操作断开、其他设备接管，或重连最终失败，窗口会清空画面并显示 **已断开** 和原因。点窗口里的 **重新连接**（其他设备已连接时点 **接管连接**）即可直接重连，无需先关闭窗口。

**断开连接** 只结束本次会话，获准的设备之后仍可连接。要停止待命并结束当前会话，在被控电脑的 **设置 → 远程连接** 关闭 **允许远程桌面**。Windows 主程序退出后，如果托盘中有 Cindy Remote Desktop，可在菜单里查看 **等待连接**、**在线**、**正在共享屏幕** 或 **正在被远程控制**，也可以选择 **关闭远程桌面**。

如果 Windows 电脑[显示在线或直连，但读取任务失败](/docs/zh-cn/troubleshooting/overview/#设备在线但读取任务失败)，先核对主程序和任务读取结果。待命服务可以独立响应远程桌面连接。

Windows 上，如果你停止了远程桌面待命服务，并禁用或删除了它的计划任务，Cindy 会为当前账号保留停止状态。要恢复服务，请在 **设置 → 远程连接** 中关闭 **允许远程桌面**，再重新开启。

从另一台电脑连接后，剪贴板同步默认开启。如果无法自动同步，可以在顶栏找 **剪贴板** 手动复制或粘贴。若被控电脑也不支持手动传输，打开顶栏的 **安全**，即可在 **剪贴板同步** 下看到不支持的提示。

## 在 Windows 上选择是否开启锁屏控制

如果查看端提示暂时无法控制 Windows 电脑，请先重新连接。若电脑确实已锁屏，可先在本机解锁，或检查锁屏控制授权。Cindy 无法确认锁屏状态时不会按已锁屏处理；画面仍可查看时只是暂时不能控制，可稍后重试。

操作普通桌面无需额外授权。若要操作锁屏界面或管理员提示，在被控电脑打开 **设置 → 远程连接 → 远程桌面 → 锁屏控制**，点 **授权开启**，在本机确认 Windows 管理员提示。取消后普通桌面仍可使用。重启或更新 Cindy 后需再次授权。

授权仅在本次运行期间有效。服务仍可能保留在 Windows 中。如果服务已停止、版本不匹配或未接受连接，可以再次点 **授权开启**，也可以直接点 **移除服务** 并确认管理员提示。状态暂时无法确认时，点 **重新检测**。

## 从 Windows 粘贴文本到 Mac

取得 Mac 桌面控制权后，在 Windows 上复制纯文本。支持自动同步的连接会把新文本写入 Mac 剪贴板，替换其中的原内容，顶栏会隐藏手动剪贴板入口。等待同步完成后，直接右键点按 Mac 输入框，选择**粘贴**，无需先按 Ctrl+V。Mac 常驻被控端目前只同步纯文本，不同步 HTML、RTF 格式或图片。

也可以点一下远程输入框，按一次 Ctrl+V。Cindy 确认写入成功后才粘贴一次。如果写入失败或剪贴板内容已改变，Cindy 会提示「未能粘贴，请确认远程桌面仍可操作后重试。」，不会粘贴旧内容。请确认仍有控制权，重新复制后再试。

如果旧版连接不支持文本剪贴板，Ctrl+V 会直接输入纯文本，Mac 剪贴板不会更新，右键粘贴可能不可用或得到旧内容。每次最多输入 **120 个 Unicode 码点**，有些表情符号会占多个码点。这个上限为 Mac 向「屏幕共享」转发按键时切换修饰键留出了空间。如果文本中有 Mac 当前键盘布局无法输入的字符，「屏幕共享」仍可能忽略整段文本。

如果提示「剪贴板内容过大，请缩小后重试。」，本次文本不会输入。请分成更小的段落粘贴。连续粘贴后，如果短文本也触发提示，可以暂停远程操作约 10 秒再试。Cindy 会按 Mac 报告的显示器数量均分可用的输入容量，即使只打开一个窗口也一样。

## 在两台电脑之间传文件

两台电脑都使用支持文件传输的 Windows 或 macOS 版 Cindy 时，打开远程桌面并取得控制权。

- **拖到远端**。把本机文件或文件夹拖到远程画面里的文件夹图标、访达或文件资源管理器的空白处，或者远端桌面。Cindy 会识别保存位置，同名项会自动加编号。无法识别时，请打开目标文件夹再拖到空白处。Mac 可能提示允许访问访达。
- **拖回本机**。在远程画面中拖动选中的文件，移到画面下方的下载区后松开。文件保存在本机「下载」中的独立文件夹里。
- **复制粘贴**。从本机发送时，先复制文件，再在远程文件夹里按粘贴快捷键。从远端取回时，在远程画面中选中文件并按复制快捷键，等到「已复制到本机」的提示出现，再到本机文件夹粘贴。Windows 使用 Ctrl+C 和 Ctrl+V，Mac 使用 ⌘C 和 ⌘V。

粘贴到 Windows 文件资源管理器时，请先点一下目标文件夹中列表的空白处。Cindy 确认位置后会直接保存文件，已有同名文件会保留，新文件自动加编号。传输完成前请保持该窗口在前台，避免切换目录或复制其他内容。

**中断后继续拖放传输**。短暂超时会自动重试。断线时请保留原窗口，10 分钟内重新连接同一台电脑，取得控制权后点 **继续传输**。源文件被修改、目标目录被替换、进程重启或任务过期后，需要重新拖放。复制粘贴不支持续传。

**传输大小和数量**。两端均支持新版传输且文件通道直连时，可以一次传输超过 1 GiB 或超过 2048 项的文件和文件夹。中转、线路未确认或旧版连接每批最多 1 GiB、2048 项，路径较长时可能需要再分批。超出这些限制的拖放在传输数据时失去直连会暂停，请在 10 分钟内恢复直连后继续。

新版传输会并行分块发送，接收盘需有足够空间并额外预留 32 MiB。可以在进度条旁取消。符号链接和两端系统无法通用的文件名暂不支持。文件剪贴板使用临时副本，请及时粘贴保存。

## 在手机上展开需要悬停的子菜单

如果轻点菜单项无法展开子菜单，打开 **操作 → 操作方式**，选择 **触控板**。滑动手指，把指针移到菜单项上停一停，无需点击。子菜单展开后，再把指针移到想选的选项上，轻点一下。

## Windows 更新后询问网络权限

Windows 防火墙按程序的完整路径匹配规则。远程桌面待命服务现在从固定位置运行受管 Node 运行时 `daemon-node.exe` 和媒体程序 `cindy-remote-media.exe`，后续更新会沿用这些位置。首次使用或从旧版迁移时，Windows 仍可能询问一次（已有安装会在下一次待命服务重启后切到固定的 Node 路径）。请按当前网络的安全要求选择。Cindy 不会自动修改防火墙规则。

## 离开电脑时保持唤醒

在要远程连接的电脑上打开 **设置 → 通用 → 离开电脑时**。如果 Cindy 在 Mac 或 Windows 电脑上检测到电池，可以选择接通电源时的睡眠策略，并单独设置 **使用电池时保持唤醒**。供电方式切换后，Cindy 会应用对应设置。未检测到电池的电脑使用同一项睡眠设置。

开启离开电脑时的隐私屏后，两种供电状态下电脑都会保持唤醒。关闭隐私屏后，Cindy 会恢复使用已保存的睡眠设置。

在 Mac 上，隐私屏开启后还可以选择 **隐私屏外观**：**默认画面** 显示插画、标志和状态提示，**纯黑** 只显示黑屏，**自定义图片** 会在所有显示器上全屏显示你选择的本地图片。选择自定义图片后可以预览、更换或清除；清除后恢复默认画面，图片文件缺失或损坏时也会回退到默认画面。

## 连接 Windows 时提示隐私屏未开启

勾选 **连接时打开隐私屏** 后，Cindy 会先检查被控电脑能否在连接前遮住所有显示器。如果不支持，连接会停止。如果看到 **正在开启隐私屏**，请等被控电脑确认遮挡完成。确认后才会显示远程画面并接受输入。等待超时会停止连接，重连时也会重新检查。

Windows 被控端默认关闭这项功能。如果电脑不支持在连接前遮住所有显示器，隐私屏开关会显示为不可用，当前连接会继续。隐私屏开启期间，现场人员可以在电脑的实体键盘上**连按两次 Esc** 断开连接。此时手机不能使用画中画。

如果之前已勾选隐私屏，但电脑无法确认遮挡，需要隐私保护时请保持断开。只有在允许现场的人看到屏幕内容时，才选择以下操作。

- 从电脑连接时，点 **关闭隐私屏并连接**。
- 从手机连接时，先点 **关闭隐私屏选项**，再点 **连接**。

## 在多屏 Mac 上找不到刚打开的窗口

远程控制 Mac 时，点击程序坞里的应用、在远端按 ⌘ Tab 切换应用，或在访达里双击文件，窗口可能出现在另一块屏幕上。识别到窗口后，远程画面默认会切到那块屏幕，Mac 上的窗口留在原位。仅查看时不会自动切屏。

在电脑端打开 **影音**，在手机端打开 **操作 → 显示**：

- 想停留在一块屏幕上，在 **显示器** 中手动切换到那块屏幕。手动切换会暂停跟随，要恢复时打开 **自动跟随窗口切屏**。
- 如果画面没有跟着切换，可以点窗口位置提示中的 **切换过去**，或在 **显示器** 中直接选择目标屏幕。
- 想把窗口本身移到正在看的屏幕上，选择 **将当前窗口移到此屏幕**。这会改变 Mac 上的窗口位置。全屏窗口无法移动时，改用切换显示器。

## 在 Mac 上开发，在 Windows 上测试

1. 两台电脑登录同一 Cindy 账号，保持在线。在 Windows 上打开 **设置 → 远程连接**，开启 **允许同账号设备控制本机**。只给信任的设备保留控制权限。
2. 在 Mac 上新建任务，点电脑图标旁的 **本机** 或当前设备名，选在线的 Windows 电脑，再选那台电脑上的项目文件夹。找不到目标电脑时，在 Mac 的 **设置 → 远程连接 → 我的设备** 里检查该电脑的 **我可以 → 控制它**。
3. 选设备不会同步 Mac 上的文件。比如要测浏览器扩展，可以给出 Windows 能访问的仓库地址和已推送的提交号，让 Cindy 在 Windows 的新目录检出并构建。如果连同本地改动一起[移动原任务](/docs/zh-cn/work/tasks/#在另一台电脑继续任务)，Mac 上的原任务会变为只读。
4. 在任务里说明验收步骤，例如「先报告电脑名和实际提交号，再构建扩展，检查安装后能否打开弹窗。逐项写出结果、失败信息和产物路径」。在 Mac 打开这个任务就能看回复。路径指向 Windows 上的文件。

如果需要 Cindy 在 Windows 上点击或输入，在那台电脑的 **设置 → 自动操作** 中开启 **自动操作电脑**，按提示完成驱动安装，让要测试的窗口保持可见。暂时不启用也能先跑命令行测试，再通过远程桌面自己检查界面。

## 打开另一台电脑上的本地网页

Cindy 在另一台电脑上启动网页服务后，会在回复里给出 `http://localhost:3000` 这样的地址。在手边的电脑上打开这个任务，直接点链接，网页就会在本机打开，远程桌面可以保持关闭。

1. 两台电脑登录同一账号，都更新到支持此功能的 Cindy，并在运行网页服务的电脑上开启 **允许同账号设备控制本机**。
2. 等回复写完，点其中以 `http://localhost` 或 `http://127.0.0.1` 开头的链接。提示会写明正在打开哪台电脑上的网页。
3. 看到 **页面已关闭** 时，回到任务再点一次链接。任务关闭、设备断开、远程控制被关闭，或网页闲置 30 分钟后，连接都会自动收回。

每次点击只打开这一个地址。网页如果还要访问另一个本地端口，那部分内容可能加载不出来。暂不支持 `https://localhost` 地址、手机，以及在 SSH 远程主机上运行的任务。
