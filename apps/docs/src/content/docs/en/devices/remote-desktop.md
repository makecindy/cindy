---
title: "View and control the computer screen"
description: "Control another computer from a phone or desktop, or start a task on a Mac to build and test a project on Windows."
sidebar:
  order: 2
sources:
  - "apps/desktop/src/main/remote-daemon-bridge/standby.ts"
  - "apps/desktop/src/main/remote-desktop-viewer/windows.ts"
  - "apps/remote-daemon/src/service/windowsStandby.ts"
  - "apps/remote-daemon/src/service/macStandby.ts"
  - "apps/desktop/src/renderer/components/settings/RemoteDesktopPermissions.tsx"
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
  - "apps/desktop/native/remote-desktop/macos-input.swift"
  - "apps/mobile/src/remote-desktop/RemoteDesktopControls.tsx"
  - "apps/mobile/src/remote-desktop/RemoteDesktopScreen.tsx"
  - "apps/desktop/src/main/remote-desktop/privacyScreen.ts"
  - "apps/desktop/src/main/remote-desktop/controller.ts"
  - "apps/desktop/src/main/remote-desktop/index.ts"
  - "apps/desktop/src/renderer/components/settings/AwayFromComputerSection.tsx"
  - "apps/desktop/src/main/remote-desktop/awayGuardService.ts"
  - "apps/desktop/src/main/remote-desktop/externalRemoteDetector.ts"
  - "apps/desktop/src/main/remote-desktop/externalRemoteAssertions.ts"
  - "apps/remote-daemon/src/platform/defaultAdapter.ts"
  - "packages/device-link/src/remoteDesktopViewerSession.ts"
  - "docs/faq.md"
verified: 2026-12-18
verifiedRevision: 848dfbb37cbff4b002895672c6b29f17ba52b736
---

Open **Remote Desktop** to see the screen, click or type yourself. To have Cindy build a project or run tests on another computer, start a task on that computer. Remote Desktop can stay off.

## Open Remote Desktop from a phone or computer

1. [Connect your phone](/docs/en/devices/mobile/) or sign in to the same account on both computers. On the computer you want to control, enable **Allow same-account devices to control this machine** under **Settings → Remote Connection**. Check that you can open a task on the target computer.
2. On the computer you want to control, open **Settings → Remote Connection** and turn on **Allow remote desktop**. On macOS, follow the prompts for Screen Recording and Accessibility in System Settings.
3. On the phone or another computer, select the target in the devices list and open **Remote Desktop**. Try scrolling a window once you see the screen.
4. Select **Disconnect** when finished. To revoke the device's access, go to **Settings → Remote Connection → My devices** on the computer you controlled. Find the phone or computer you connected from and turn off **Control this device** in its **It can** row.

On a Mac, **Cindy Remote Desktop** needs its own permissions. Open each missing permission from Cindy and turn on **Cindy Remote Desktop** in System Settings. If it is missing, drag the app from the floating guide or use **Show Cindy Remote Desktop in Finder** and drag it from Finder. For screen access, use the **Screen & System Audio Recording** list, above **System Audio Recording Only**. Cindy checks access automatically. If macOS asks you to reopen the app, follow the prompt.

If tasks open but the screen does not appear, check the remote desktop switch and screen permission on the host. If the screen appears but clicks do nothing, check the input permission.

When you connect from another computer, the viewer may show the last frame while it says **Reconnecting**. Mouse and keyboard input pause until the connection recovers. If the host ends the session, another device takes over, or reconnection fails, the viewer clears the screen and shows **Disconnected** with the reason. To connect again, first close the window that says **Disconnected**. Then select the computer in the devices list and open **Remote Desktop**.

On Windows, if you stop the standby service and disable or delete its scheduled task, Cindy leaves it stopped for the current account. To restore it, turn **Allow remote desktop** off and back on under **Settings → Remote Connection**.

## Choose whether to enable lock screen control on Windows

Regular desktop control needs no additional permission. For the lock screen and administrator prompts, open **Settings → Remote connection → Remote desktop → Lock screen control** on the remote PC and approve the administrator request locally. Canceling leaves regular desktop access available. Approve again after restarting or updating Cindy.

If the status is unclear, select **Check again**. When finished, select **Remove service** and check that lock screen control is off.

## Open a submenu that requires hovering on a phone

If tapping a menu item doesn’t open its submenu, go to **Controls → Input mode → Trackpad**. Slide your finger to move the pointer onto the item and pause without tapping. When the submenu opens, slide the pointer to the option you want and tap once.

## If Windows asks for network access after an update

Windows Firewall matches app rules by the full path to the program. The remote desktop standby service now runs `daemon-node.exe` and `cindy-remote-media.exe` from fixed locations across updates. Windows may still prompt you the first time you use it or when you upgrade from an older version (existing installations switch to the fixed Node path on the next standby service restart). Follow the security requirements for your network. Cindy leaves your firewall rules unchanged.

## When a Windows PC cannot confirm the privacy screen

If **Privacy screen while connected** is selected, Cindy first checks whether the PC can cover all displays before connecting. If the PC lacks this feature, the connection stops. If you see **Turning on the privacy screen**, wait for the PC to confirm coverage. Only then will the viewer show video and accept input. The connection stops if confirmation takes too long. Cindy checks again on reconnect.

Windows hosts in this release do not yet support this protection at connection time. If you need privacy, stay disconnected. Proceed only if people at the PC may see the screen.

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

## Cover a Mac’s screen after disconnecting another remote app

If you connect with Apple Screen Sharing, Apple Remote Desktop, RustDesk, NetEase UU Remote, or Yosei, Cindy can try to cover the Mac’s screen when you disconnect. This option is off by default. Turn it on separately on each Mac you control running macOS 14 or later.

1. On the Mac you control, open **Settings → General → When You're Away** and select **Use privacy screen instead of locking**. This replaces automatic display sleep and locking so AI can keep working behind the privacy screen.
2. Follow any prompts for Accessibility access, choose an idle delay, then turn on **Show privacy screen after external remote control ends**.
3. Connect from another device, disconnect, and check the Mac’s screen. As soon as Cindy confirms that the last remote session has ended, it tries to show the privacy screen. Using the Mac’s keyboard or mouse won’t cancel this. If the privacy screen fails to start, Cindy tries to lock the Mac.

The desktop may stay visible while Cindy detects the disconnect. If Cindy can’t confirm it, the usual idle delay still applies. A privacy screen can’t replace the system lock. Before disconnecting, lock the Mac manually and check for the macOS login screen. If you only see the Cindy privacy screen, press Space once and check again.

For UU Remote and Yosei, Cindy checks whether the app requests that the display stay awake for a remote session. Keeping Yosei online alone won’t trigger the privacy screen.

If you see the macOS Lock Screen after disconnecting, check the automatic lock setting in UU Remote or **Lock after a session** in Yosei. When a remote app locks the Mac first, Cindy leaves it locked. It won't unlock the Mac or add a privacy screen.
