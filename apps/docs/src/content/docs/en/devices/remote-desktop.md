---
title: "View and control the computer screen"
description: "Enable screen and input access on the computer, then connect from another device."
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/components/settings/RemoteControlSection.tsx"
  - "docs/product-rules/privacy-screen.md"
  - "docs/faq.md"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

1. [Connect your phone](/docs/en/devices/mobile/) and check that you can open a task on the computer.
2. On the computer you want to control, open **Settings → Remote connections** and enable remote desktop. On macOS, follow the prompts for Screen Recording and Accessibility in System Settings.
3. On the phone or another computer, select the target in the devices list and open **Remote Desktop**. Try scrolling a window once you see the screen.
4. Disconnect when finished. To prevent that device from reconnecting, use the revoke-access option in the disconnect dialog.

If tasks open but the screen does not appear, check the remote desktop switch and screen permission on the host. If the screen appears but clicks do nothing, check the input permission.
