---
title: "View and control the computer screen"
description: "Control another computer from a phone or desktop, or start a task on a Mac to build and test a project on Windows."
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

Open **Remote Desktop** to see the screen, click or type yourself. To have Cindy build a project or run tests on another computer, start a task on that computer. Remote Desktop can stay off.

## Open Remote Desktop from a phone or computer

First check which devices on your account can control this computer. With device control and Remote Desktop enabled, a background service can wait for connections after you quit Cindy. Windows registers a scheduled task that starts the service when the current user signs in. Screen sharing begins only when a Remote Desktop session starts.

1. [Connect your phone](/docs/en/devices/mobile/) or sign in to the same account on both computers. On the computer you want to control, enable **Allow same-account devices to control this machine** under **Settings → Remote Connection**. Check that you can open a task on the target computer.
2. On the computer you want to control, open **Settings → Remote Connection** and turn on **Allow remote desktop**. On macOS, follow the prompts to allow screen recording and keyboard and mouse control.
3. On the phone or another computer, select the target in the devices list and open **Remote Desktop**. Try scrolling a window once you see the screen.
4. Select **Disconnect** when finished. To revoke the device's access, go to **Settings → Remote Connection → My devices** on the computer you controlled. Find the phone or computer you connected from and turn off **Control this device** in its **It can** row.

On the host Mac, **Cindy Remote Desktop** has its own permissions. Click **Open System Settings** next to a missing permission and look for the app name shown in the floating guide. For screen access, use the upper list, **Screen & System Audio Recording**.

On **macOS 27.3 or later**, follow the steps for each missing permission.

- For **screen recording**, turn on the app’s switch if it’s listed. Otherwise, click **+** below the recording list. Drag the app from the guide into the file picker. Check the selection, click **Open**, and follow the system prompts.
- For **keyboard and mouse control**, open **System & App Protection Override** and click **+** below the list. Drag the app from the guide into the file picker, then click **Add**. If it’s already listed, click **ⓘ** next to it to review access. Remote input requires control of the entire Mac. It won’t work with access to selected apps only. Review the scope before granting permission.

On **macOS 27.2 or earlier**, turn on the app’s switch in the Screen Recording or Accessibility list. If the app is missing, drag the highlighted app card from the guide into the list and follow the prompts.

If dragging has no effect, click **Copy app path** in the guide and use **+** below the list to open the file picker. Press **⇧⌘G**, paste the path, and press Return. Check the selection and click **Open** or **Add**. Cindy checks the permission status automatically. If macOS asks you to reopen the app, follow the prompt.

If tasks open but the screen does not appear, check the remote desktop switch and screen permission on the host. If the screen appears but clicks do nothing, check the input permission.

When you connect from another computer, the viewer may show the last frame while it says **Reconnecting**. Mouse and keyboard input pause until the connection recovers. If the host ends the session, disconnects due to inactivity, another device takes over, or reconnection fails, the viewer clears the screen and shows **Disconnected** with the reason. Select **Reconnect** (or **Take over connection** when another device is connected) right in the viewer window to connect again without closing it.

**Disconnect** ends the current session. Authorized devices can still reconnect. To stop standby and end the current session, turn off **Allow remote desktop** under **Settings → Remote Connection** on the host. After you quit Cindy on Windows, look for Cindy Remote Desktop in the system tray. If present, its menu shows **Waiting for a connection**, **Online**, **Screen being viewed** or **Being controlled** and offers **Turn Off Remote Desktop**.

If [the device is online but tasks fail to load](/docs/en/troubleshooting/overview/#device-online-but-tasks-fail-to-load), check the main app and the latest task read. The standby service can handle Remote Desktop connections independently.

On Windows, if you stop the standby service and disable or delete its scheduled task, Cindy leaves it stopped for the current account. To restore it, turn **Allow remote desktop** off and back on under **Settings → Remote Connection**.

When you connect from another computer, clipboard sync is on by default. If the host doesn’t support automatic sync, look for **Clipboard** in the toolbar to copy or paste manually. If the host doesn’t support manual transfers either, open **Security** in the toolbar. A message under **Clipboard sync** explains that the setting is unavailable.

## Choose whether to enable lock screen control on Windows

If the viewer says it can’t control the Windows PC right now, try reconnecting first. If the PC is locked, unlock it locally or check the lock screen control permission. When Cindy can’t tell whether the PC is locked, it does not treat the PC as locked; if the screen stays visible but input is unavailable, try again later.

Regular desktop control needs no additional permission. For the lock screen and administrator prompts, open **Settings → Remote connection → Remote desktop → Lock screen control** on the remote PC and approve the administrator request locally. Canceling leaves regular desktop access available. Approve again after restarting or updating Cindy.

Approval lasts only while Cindy is running. The service may remain registered in Windows. If it stops, its version differs, or it refuses the connection, select **Authorize** again or select **Remove service** directly and approve the administrator prompt. If the status is unclear, select **Check again**.

## Paste text from Windows into a Mac

After taking control of the Mac desktop, copy plain text on Windows. On supported connections, Cindy automatically replaces the Mac clipboard contents with the new text and hides the manual clipboard control in the toolbar. Wait for sync, then right-click a text field on the Mac and choose **Paste**. You do not need to press Ctrl+V first. The Mac standby service currently syncs plain text only. HTML and RTF formatting and images are not supported.

You can also click the remote text field and press Ctrl+V once. Cindy verifies the write before pasting once. If the write fails or the clipboard changes, Cindy displays “Could not paste. Make sure remote control is available and try again.” It does not paste stale content. Check that you still have control, then copy the text again and retry.

On older connections without text clipboard support, Ctrl+V types plain text directly and leaves the Mac clipboard unchanged. The Paste menu may be unavailable or paste old content. Keep each section to **120 Unicode code points** or fewer. Some emoji count as several code points. This limit leaves room for modifier keys when the Mac forwards keystrokes to Screen Sharing. If the Mac keyboard layout cannot type a character, Screen Sharing may still drop the entire section.

If you see “Clipboard content is too large. Reduce its size and try again.”, Cindy rejected the entire paste. Split the text into smaller sections. If a short section still fails after several pastes, pause remote input for about 10 seconds and try again. Cindy divides the available input capacity among the displays reported by the Mac, even if only one window is open.

## Transfer files between computers

Both computers need a version of Cindy for Windows or macOS that supports file transfers. Open Remote Desktop and take control.

- **Drag to the remote computer.** Drop local files or folders on a folder icon, an empty area of Finder or File Explorer, or the remote desktop. Cindy identifies the destination and adds a number if a name already exists. If the destination is unclear, open the folder and drop on empty space. macOS may ask for permission to access Finder.
- **Drag back to this computer.** Drag the selected remote files to the download area that appears at the bottom of the viewer. Find them in a new folder under Downloads on this computer.
- **Copy and paste.** Copy local files and use the paste shortcut in the remote folder. To bring files back, select them in the remote view and press the copy shortcut. Wait for the confirmation before pasting into a local folder. Use Ctrl+C and Ctrl+V on Windows, or ⌘C and ⌘V on Mac.

When pasting into Windows File Explorer, click an empty spot in the destination folder's file list first. Once Cindy confirms the folder, it saves the files there and adds a number to any new file whose name is already taken. Keep that window in front and avoid switching folders or copying anything else until the transfer finishes.

**Resume an interrupted drag.** Cindy retries brief timeouts automatically. If disconnected, keep the viewer open, reconnect to the same computer within 10 minutes, regain control, and choose **Resume transfer**. Start over if the source changes, the destination is replaced, either process restarts, or the transfer expires. Clipboard transfers cannot resume.

**Batch size and item count.** When both computers support the new file transfer protocol and the file connection is direct, you can send more than 1 GiB or 2,048 items in one batch. Relayed, unverified, and older connections allow up to 1 GiB and 2,048 files and folders combined per batch. Long paths may require smaller batches. If a larger drag transfer loses its direct connection while sending data, restore the direct connection and resume within 10 minutes.

For parallel transfers, the receiving drive needs space for the files plus 32 MiB. You can cancel beside the progress bar. Symbolic links and incompatible filenames are unsupported. The clipboard holds temporary copies, so paste them promptly.

## Open a submenu that requires hovering on a phone

If tapping a menu item doesn’t open its submenu, go to **Controls → Input mode → Trackpad**. Slide your finger to move the pointer onto the item and pause without tapping. When the submenu opens, slide the pointer to the option you want and tap once.

## If Windows asks for network access after an update

Windows Firewall matches app rules by the full path to the program. The remote desktop standby service now runs `daemon-node.exe` and `cindy-remote-media.exe` from fixed locations across updates. Windows may still prompt you the first time you use it or when you upgrade from an older version (existing installations switch to the fixed Node path on the next standby service restart). Follow the security requirements for your network. Cindy leaves your firewall rules unchanged.

## Keep the computer awake while you are away

On the computer you want to access, open **Settings → General → When You're Away**. On a Mac or Windows PC where Cindy detects a battery, choose the plugged-in sleep behavior and set **Keep awake on battery power** separately. Cindy applies the matching setting when the power source changes. Computers without a detected battery use the single sleep setting.

When the away privacy screen is enabled, it keeps the computer awake on either power source. Your sleep settings apply again when you turn the away privacy screen off.

On a Mac, after turning on the privacy screen you can also choose **Privacy screen appearance**: **Default** shows the illustration, logo, and status, **Solid black** shows only a black screen, and **Custom image** shows the local picture you choose full screen on every display. You can preview, change, or clear the custom image; clearing restores the default screen, and a missing or damaged image also falls back to it.

## When a Windows PC cannot confirm the privacy screen

If **Privacy screen while connected** is selected, Cindy first checks whether the PC can cover all displays before connecting. If the PC lacks this feature, the connection stops. If you see **Turning on the privacy screen**, wait for the PC to confirm coverage. Only then will the viewer show video and accept input. The connection stops if confirmation takes too long. Cindy checks again on reconnect.

This feature is off by default on Windows. If the PC cannot cover all displays before connecting, the switch stays unavailable and your current connection continues. During a protected session, press **Esc twice** on the PC’s physical keyboard to disconnect. Picture in Picture is unavailable during that session.

If you previously selected the option and the PC cannot confirm coverage, stay disconnected if you need privacy. Proceed only if people at the PC may see the screen.

- From a computer, select **Turn off the privacy screen and connect**.
- From a phone, select **Turn off the privacy screen option**, then **Connect**.

## Find a window on a Mac with multiple displays

When you click an app in the Dock, send ⌘ Tab to the remote Mac, or double-click a file in Finder, the window may open on another display. By default, the remote view switches to that display when Cindy locates the window. The window stays in place on the Mac. View-only sessions never switch automatically.

Open **Display & Sound** on a computer or **Controls → Display** on a phone:

- To stay on a particular display, switch to it manually under **Display**. This pauses automatic switching. Turn on **Follow the active window** to resume.
- If the view doesn’t switch, select **Switch** in the window location prompt or choose the display directly under **Display**.
- To bring the window to the display you’re viewing, select **Move the active window here**. This changes the window’s position on the Mac. If a full-screen window can’t move, switch displays instead.

## Develop on a Mac and test on Windows

1. Sign in to the same Cindy account on both computers and keep them online. On Windows, open **Settings → Remote Connection** and enable **Allow same-account devices to control this machine**. Keep control enabled only for devices you trust.
2. Start a new task on the Mac. Click **Local** or the current device name beside the computer icon, choose the online Windows computer, then pick a project folder on that computer. If the computer is missing, open **Settings → Remote Connection → My devices** on the Mac and check **I can → Control it** for that computer.
3. Selecting a device leaves your Mac files in place. To test a browser extension, for example, give Cindy a repository URL accessible from Windows and a commit you have pushed. Ask it to check out that revision in a new folder on Windows and build it there. You can also [move the original task](/docs/en/work/tasks/#continue-a-task-on-another-computer) with its local changes. This makes the original task read-only on the Mac.
4. Describe what to verify. Try “Report the computer name and checked-out commit first. Build the extension, install it and check that the popup opens. List the results, any errors and the output path.” Open the same task on the Mac to read the reply. The path points to a file or folder on Windows.

For Cindy to click or type on Windows, turn on **Computer automation** under **Settings → Automation** on that computer. Follow the driver installation prompts and keep the target window visible. You can also leave automation off, run command-line tests first and use Remote Desktop to check the interface yourself.

## Open a local web page from another computer

When Cindy starts a web service on another computer, its reply includes an address such as `http://localhost:3000`. Open the task on the computer in front of you and click the link. The page opens there, and Remote Desktop can stay off.

1. Sign in to the same account on both computers and update both to a version of Cindy that supports this. On the computer running the web service, enable **Allow same-account devices to control this machine**.
2. Wait for the reply to finish, then click a link that starts with `http://localhost` or `http://127.0.0.1`. A notice names the computer whose page is opening.
3. If you see **This page is closed**, go back to the task and click the link again. The connection ends when the task is closed, the device disconnects, remote control is turned off or the page has been idle for 30 minutes.

Each click opens only that address. If the page also relies on another local port, that part may not load. Addresses starting with `https://localhost`, phones and tasks running on an SSH host are not supported yet.
