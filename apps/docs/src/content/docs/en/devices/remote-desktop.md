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
  - "apps/desktop/src/renderer/components/settings/AwayFromComputerSection.tsx"
  - "apps/desktop/src/main/remote-desktop/awayGuardService.ts"
  - "apps/desktop/src/main/remote-desktop/externalRemoteDetector.ts"
  - "apps/desktop/src/main/remote-desktop/externalRemoteAssertions.ts"
  - "docs/faq.md"
verified: 2026-12-16
verifiedRevision: 1ff0cd6fa040db09ce504b5611b2334af0c905db
---

1. [Connect your phone](/docs/en/devices/mobile/) and check that you can open a task on the computer.
2. On the computer you want to control, open **Settings → Remote Connection** and turn on **Allow remote desktop**. On macOS, follow the prompts for Screen Recording and Accessibility in System Settings.
3. On the phone or another computer, select the target in the devices list and open **Remote Desktop**. Try scrolling a window once you see the screen.
4. Select **Disconnect** when finished. To revoke the device's access, go to **Settings → Remote Connection → My devices** on the computer you controlled. Find the phone or computer you connected from and turn off **Control this device** in its **It can** row.

If tasks open but the screen does not appear, check the remote desktop switch and screen permission on the host. If the screen appears but clicks do nothing, check the input permission.

## Cover a Mac’s screen after disconnecting another remote app

If you connect with Apple Screen Sharing, Apple Remote Desktop, RustDesk, NetEase UU Remote, or Yosei, Cindy can try to cover the Mac’s screen when you disconnect. This option is off by default. Turn it on separately on each Mac you control running macOS 14 or later.

1. On the Mac you control, open **Settings → General → When You're Away** and select **Use privacy screen instead of locking**. This replaces automatic display sleep and locking so AI can keep working behind the privacy screen.
2. Follow any prompts for Accessibility access, choose an idle delay, then turn on **Show privacy screen after external remote control ends**.
3. Connect from another device, disconnect, and check the Mac’s screen. As soon as Cindy confirms that the last remote session has ended, it tries to show the privacy screen. Using the Mac’s keyboard or mouse won’t cancel this. If the privacy screen fails to start, Cindy tries to lock the Mac.

The desktop may stay visible while Cindy detects the disconnect. If Cindy can’t confirm it, the usual idle delay still applies. A privacy screen can’t replace the system lock. To make sure the Mac is locked, lock it manually before disconnecting.

For UU Remote and Yosei, Cindy checks whether the app requests that the display stay awake for a remote session. Keeping Yosei online alone won’t trigger the privacy screen.

If you see the macOS Lock Screen after disconnecting, check the automatic lock setting in UU Remote or **Lock after a session** in Yosei. When a remote app locks the Mac first, Cindy leaves it locked. It won't unlock the Mac or add a privacy screen.
