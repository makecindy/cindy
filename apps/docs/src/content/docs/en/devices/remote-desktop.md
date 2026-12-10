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
  - "docs/faq.md"
  - "apps/desktop/src/renderer/features/input-handoff/InputHandoffCard.tsx"
  - "apps/mobile/src/inputHandoff/InputHandoffCard.tsx"
  - "packages/device-link/src/pluginOauthAuthentication.ts"
verified: 2026-12-10
verifiedRevision: 2b6e7c6627104f0d808eb9365a2b33a991c2b9c1
---

1. [Connect your phone](/docs/en/devices/mobile/) and check that you can open a task on the computer.
2. On the computer you want to control, open **Settings → Remote Connection** and turn on **Allow remote desktop**. On macOS, follow the prompts for Screen Recording and Accessibility in System Settings.
3. On the phone or another computer, select the target in the devices list and open **Remote Desktop**. Try scrolling a window once you see the screen.
4. Select **Disconnect** when finished. To revoke the device's access, go to **Settings → Remote Connection → My devices** on the computer you controlled. Find the phone or computer you connected from and turn off **Control this device** in its **It can** row.

If tasks open but the screen does not appear, check the remote desktop switch and screen permission on the host. If the screen appears but clicks do nothing, check the input permission.

If a secure input card says the device clocks differ, enable automatic system time on both devices, then retry the input. Keep Cindy up to date on the phone or computer you submit the input from.
