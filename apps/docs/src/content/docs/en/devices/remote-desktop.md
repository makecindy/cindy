---
title: "View and control the computer screen"
description: "Enable screen and input access on the computer, then connect from another device."
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/components/settings/RemoteControlSection.tsx"
  - "apps/desktop/src/renderer/components/settings/MyDevicesPanel.tsx"
  - "apps/desktop/src/renderer/features/remote-desktop/RemoteDesktopViewerWindow.tsx"
  - "apps/desktop/src/renderer/features/remote-desktop/viewerController.ts"
  - "apps/desktop/native/remote-desktop/macos-input.swift"
  - "apps/mobile/src/remote-desktop/RemoteDesktopControls.tsx"
  - "apps/mobile/src/remote-desktop/RemoteDesktopScreen.tsx"
  - "apps/desktop/src/main/remote-desktop/privacyScreen.ts"
  - "docs/faq.md"
verified: 2026-12-12
verifiedRevision: e69f836ab652d36e0ba97b17051caaf2cbbf66df
---

1. [Connect your phone](/docs/en/devices/mobile/) and check that you can open a task on the computer.
2. On the computer you want to control, open **Settings → Remote Connection** and turn on **Allow remote desktop**. On macOS, follow the prompts for Screen Recording and Accessibility in System Settings.
3. On the phone or another computer, select the target in the devices list and open **Remote Desktop**. Try scrolling a window once you see the screen.
4. Select **Disconnect** when finished. To revoke the device's access, go to **Settings → Remote Connection → My devices** on the computer you controlled. Find the phone or computer you connected from and turn off **Control this device** in its **It can** row.

If tasks open but the screen does not appear, check the remote desktop switch and screen permission on the host. If the screen appears but clicks do nothing, check the input permission.

## Find a window on a Mac with multiple displays

When you click an app in the Dock, send ⌘ Tab to the remote Mac, or double-click a file in Finder, the window may open on another display. By default, the remote view switches to that display when Cindy locates the window. The window stays in place on the Mac. View-only sessions never switch automatically.

Open **Display & Sound** on a computer or **Controls → Display** on a phone:

- To stay on a particular display, switch to it manually under **Display**. This pauses automatic switching. Turn on **Follow the active window** to resume.
- If the view doesn’t switch, select **Switch** in the window location prompt or choose the display directly under **Display**.
- To bring the window to the display you’re viewing, select **Move the active window here**. This changes the window’s position on the Mac. If a full-screen window can’t move, switch displays instead.
