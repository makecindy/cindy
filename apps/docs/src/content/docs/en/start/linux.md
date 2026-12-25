---
title: "Install or repair updates on Linux"
description: "Match the update procedure to the way you installed Cindy."
sidebar:
  order: 2
sources:
  - "docs/linux.md"
  - "apps/desktop/resources/linux/**"
verified: 2026-12-14
verifiedRevision: 7da23a485c10ef47748974dafb55ed8a0e580470
---

Run `uname -m` to check the architecture. Choose amd64 for x86_64 or arm64 for aarch64 on the [installation page](/docs/en/start/install/).

- **Ubuntu system install** — Open the downloaded .deb with the software installer or apt. After an in-app update downloads, restart and approve the system authorization prompt.
- **Arch / Omarchy / Fedora user install** — Run the command from the download page in your signed-in desktop user's terminal. The installer needs a working desktop keyring. Launch Cindy from the applications menu.
- **Distribution or AUR package** — Use the package manager that installed Cindy to update it.

If you see “This installation cannot update itself”, check which method originally installed it. Restore any missing tools or directory write access and check again, or upgrade through your original installer. [Full prerequisites and recovery instructions](https://github.com/makecindy/cindy/blob/main/docs/linux.md)
