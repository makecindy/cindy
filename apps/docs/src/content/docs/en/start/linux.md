---
title: "Install or repair updates on Linux"
description: "Match the update procedure to the way you installed Cindy."
sidebar:
  order: 2
sources:
  - "docs/linux.md"
  - "apps/desktop/resources/linux/**"
  - "docs/host/first-reply.md"
  - "apps/host/src/login-cli.mjs"
  - "apps/host/src/auth/phone-login.mjs"
  - "apps/host/src/auth/login.mjs"
verified: 2026-12-17
verifiedRevision: e21cf6b22b041eb9201c2365ad2dd180a4d45bfd
---

Run `uname -m` to check the architecture. Choose amd64 for x86_64 or arm64 for aarch64 on the [installation page](/docs/en/start/install/).

- **Ubuntu system install** — Open the downloaded .deb with the software installer or apt. After an in-app update downloads, restart and approve the system authorization prompt.
- **Arch / Omarchy / Fedora user install** — Run the command from the download page in your signed-in desktop user's terminal. The installer needs a working desktop keyring. Launch Cindy from the applications menu.
- **Distribution or AUR package** — Use the package manager that installed Cindy to update it.

If you see “This installation cannot update itself”, check which method originally installed it. Restore any missing tools or directory write access and check again, or upgrade through your original installer. [Full prerequisites and recovery instructions](https://github.com/makecindy/cindy/blob/main/docs/linux.md)

## Sign in to standalone Cindy Host over SSH

If you installed [Cindy Host](https://github.com/makecindy/cindy/blob/main/docs/host/first-reply.md) separately, unlock the system keyring and check that the Host region matches your personal account.

1. Run `cindy-host login --help` in an interactive SSH terminal. If the help lists `--method=phone`, run `cindy-host login --method=phone`.
2. Review the terms and privacy policy. If you agree, enter your phone number and press Enter to request a text message. Enter the six-digit code and press Enter again. Both inputs stay hidden. Press Ctrl+C to cancel.
3. Once signed in, restart Host if prompted.

If your build or region lacks SMS sign-in or web verification is required, run `cindy-host login --no-open`, choose an available social sign-in method and open the authorization link in a browser on another device. Keep the link private.
