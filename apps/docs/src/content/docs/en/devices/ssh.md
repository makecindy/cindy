---
title: "Connect an SSH host"
description: "Add a host, verify its identity and diagnose key-agent problems."
sidebar:
  order: 3
sources:
  - "apps/desktop/src/renderer/components/new-chat/AddRemoteProjectDialog.tsx"
  - "apps/desktop/src/renderer/components/settings/SshKeySetupDialog.tsx"
  - "packages/maker-remote-ssh/src/sshAuthentication.ts"
  - "packages/maker-remote-ssh/src/bootstrap/installer.ts"
verified: 2026-12-17
verifiedRevision: bca458464a45aa89b82382ac5ebfc9e85cef9827
---

Have the hostname, port, username and an SSH key accepted by the server ready. Get its host-key fingerprint from the administrator or a trusted console.

1. Find **Remote machines** in Settings and add a host. Enter its connection details.
2. For a key held by the system agent, choose **SSH agent (recommended)**. Open **Manage keys** to see whether the key is loaded and unlock it if necessary.
3. Connect and verify the displayed fingerprint. Once connected, choose the host and a remote working directory in a supported task.

When the desktop client is connected to the background service, open **Add remote project → Browse folders**, select a saved project and allow access for the current window. You can browse within that project, but you can’t open symbolic links. Pressing Enter for a missing subfolder keeps the path and the previous listing. To create the folder, click **Add project** and confirm.

For `SSH_AGENT_UNAVAILABLE`, run `ssh-add -l` in the computer's terminal to list loaded keys. If the host key changed, verify the new fingerprint from the server console before updating trust. [Look up an error code](/docs/en/reference/errors/)

If starting a Claude Code task reports `ENOTEMPTY (rename)`, npm could not replace a non-empty directory on the SSH host. Ask the administrator to check that directory and any files still in use by running sessions. After the conflict is resolved, retry installation from the host details. Automatic task starts can reuse the same error for up to one minute.
