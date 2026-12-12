---
title: "View and control the computer screen"
description: "Enable screen and input access on the computer, then connect from another device."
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

1. [Connect your phone](/docs/en/devices/mobile/) and check that you can open a task on the computer.
2. On the computer you want to control, open **Settings → Remote Connection** and turn on **Allow remote desktop**. On macOS, follow the prompts for Screen Recording and Accessibility in System Settings.
3. On the phone or another computer, select the target in the devices list and open **Remote Desktop**. Try scrolling a window once you see the screen.
4. Select **Disconnect** when finished. To revoke the device's access, go to **Settings → Remote Connection → My devices** on the computer you controlled. Find the phone or computer you connected from and turn off **Control this device** in its **It can** row.

If tasks open but the screen does not appear, check the remote desktop switch and screen permission on the host. If the screen appears but clicks do nothing, check the input permission.

## Use an external keyboard and mouse on Android

After connecting, open **Controls → Keyboard and mouse**. For each computer, you can set the scroll direction and sensitivity, and assign actions to mouse side buttons or a keyboard shortcut.

By default, the toolbar hides when you use a mouse. To bring it back, move the pointer to the right or bottom edge, or tap the screen. When the toolbar is hidden, the first tap reveals the controls. Tap again to click on the computer.

Spread two fingers to zoom in, then lift one finger and slide the other to pan. The pointer on the computer stays in place. To drag a window or file, lift both fingers first, then touch and hold before dragging.

In split screen or a small window, scroll the side toolbar to reach any buttons that are out of view. Press Android’s Back button to go up one level in settings or close the keyboard or window list.

- On a Mac, turn on **Use left Ctrl for ⌘ shortcuts** if you prefer Ctrl for common shortcuts. You can still use right Ctrl+C to interrupt a terminal command.
- Turn on **Copy and paste across devices** to copy a selection from the computer to Android and paste from the Android clipboard into the computer. This is off by default.
- Press Ctrl + Alt + ← or → to switch displays. If the host supports dragging between displays, hold the left mouse button while switching to move a window or file to another display. When using a temporary resolution, release the mouse button before switching displays.
