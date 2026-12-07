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
  - "apps/desktop/src/main/input-handoff/stepExtractor.ts"
  - "apps/desktop/src/main/remote-desktop-viewer/windows.ts"
  - "docs/faq.md"
verified: 2026-12-07
verifiedRevision: f27f5cb6ded27e846cdc4b8f41d072858760a165
---

1. [Connect your phone](/docs/en/devices/mobile/) and check that you can open a task on the computer.
2. On the computer you want to control, open **Settings → Remote Connection** and turn on **Allow remote desktop**. On macOS, follow the prompts for Screen Recording and Accessibility in System Settings.
3. On the phone or another computer, select the target in the devices list and open **Remote Desktop**. Try scrolling a window once you see the screen.
4. Select **Disconnect** when finished. To revoke the device's access, go to **Settings → Remote Connection → My devices** on the computer you controlled. Find the phone or computer you connected from and turn off **Control this device** in its **It can** row.

If tasks open but the screen does not appear, check the remote desktop switch and screen permission on the host. If the screen appears but clicks do nothing, check the input permission.

## Answer a sign-in request from another computer

If the card shows username and password fields, enter your answers there. If it shows the window instead, open the live view when offered, click the input you want, and paste plain text using the shortcut on your own computer. The single-window view sends the text to that window. It does not sync the other computer’s clipboard.
