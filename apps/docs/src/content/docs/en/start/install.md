---
title: "Install and update Cindy"
description: "Choose the desktop installer for your system and processor and open Cindy for the first time."
sidebar:
  order: 1
sources:
  - "apps/desktop/scripts/package-desktop.mjs"
  - "docs/linux.md"
  - "apps/desktop/src/renderer/components/sidebar/UpdateBanner.tsx"
  - "apps/desktop/cindy-updater/src-tauri/tauri.conf.json"
  - "apps/desktop/cindy-updater/ui/app.js"
  - "apps/desktop/cindy-updater/README.md"
verified: 2026-12-18
verifiedRevision: 663741088aec23bc66a1446beaea173f1a1ade8e
---

Start on the download page for your edition. Use the same edition on your phone and computer if you want to connect them.

:::global
[Open the Global edition download page](https://cindy.app/download)
:::

:::cn
[Open the China edition download page](https://cindy.cn/download)
:::

1. **Mac** — Open About This Mac from the Apple menu. Choose the Apple silicon installer for an M-series chip or the Intel installer for an Intel processor. Open the DMG, drag Cindy to Applications and launch it there.
2. **Windows** — Download and run the Windows x64 installer. Open Cindy from the Start menu after setup.
3. **Linux** — On Ubuntu, download the .deb for your architecture and open it in your system installer. On Arch, Omarchy or Fedora, copy the user-install command from the Linux section of the download page and run it under your desktop account. [Linux installation and updates](/docs/en/start/linux/)

When the sign-in screen appears, [start your first task](/docs/en/start/first-task/). To check for later updates, open **Settings → About**. Wait for running tasks to finish before relaunching.

On Windows, you can switch to another app or click **Minimize** (−) in the upper-right corner of the update window. The update continues in the background. Click the updater icon on the taskbar to check progress.

If you don't see the button, your installed version of Cindy may still use an older updater. After you install a release that includes the new updater, the button will appear on your next update.
