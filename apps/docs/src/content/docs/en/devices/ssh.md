---
title: "Connect an SSH host"
description: "Add a host, verify its identity and diagnose key-agent problems."
sidebar:
  order: 3
sources:
  - "apps/desktop/src/renderer/components/settings/RemoteSection.tsx"
  - "apps/desktop/src/renderer/components/new-chat/AddRemoteProjectDialog.tsx"
  - "apps/desktop/src/renderer/components/settings/SshKeySetupDialog.tsx"
  - "packages/maker-remote-ssh/src/sshAuthentication.ts"
  - "packages/maker-remote-ssh/src/bootstrap/installer.ts"
verified: 2026-12-17
verifiedRevision: b7b01a200683a23375b365e39b75954c06caae31
---

Have the hostname, port, username and an SSH key accepted by the server ready. Get its host-key fingerprint from the administrator or a trusted console.

1. Open **Settings → Remote Connection** and expand **SSH remote hosts**. Click **Add** and enter the connection details. In client mode, you can’t add, edit, or remove hosts here. To connect to an existing host, click the refresh icon to reload your SSH configuration, then select the host from the list.
2. For a key held by the system agent, choose **SSH agent (recommended)**. Open **Manage keys** to see whether the key is loaded and unlock it if necessary.
3. Connect and verify the displayed fingerprint. Once connected, choose the host and a remote working directory in a supported task.

When adding a remote project, if the window asks for access to an existing project, select the project and allow access. If you enter a new subfolder path and press Enter, the path and current listing stay in place. Click **Add project** and confirm to create the folder. Symbolic links in this list cannot be opened. Choose the actual directory instead.

For `SSH_AGENT_UNAVAILABLE`, run `ssh-add -l` in the computer's terminal to list loaded keys. If the host key changed, verify the new fingerprint from the server console before updating trust. [Look up an error code](/docs/en/reference/errors/)

If starting a Claude Code task reports `ENOTEMPTY (rename)`, the installer quarantines stale Claude package directories and retries the install once. Files still in use are left in the quarantine directory so existing sessions can finish. If the retry still fails, ask the administrator to check the remote runtime directory and running sessions, then retry installation from the host details. Automatic task starts can reuse the same error for up to one minute.

## Device terminal

The standalone device terminal window keeps its SSH connection alive while idle by default. If your own SSH configuration already sets `ServerAliveInterval` (including `0` to turn it off), Cindy respects your setting instead of adding its own. Refreshing the terminal window keeps the session for about 60 seconds for the same account and device, restoring the original connection and recent output; closing the window, waiting longer, or switching accounts does not restore it. The "Keep session (tmux)" switch at the top of the window is off by default. When it is on and tmux is installed on the device, reconnecting returns to the same tmux session; if tmux is missing, the window says the session can't be kept.
