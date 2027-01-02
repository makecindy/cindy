---
title: "Connect an SSH host"
description: "Find out when Cindy asks you to verify the host key, add an SSH host and troubleshoot connections."
sidebar:
  order: 3
sources:
  - "apps/desktop/src/renderer/components/settings/RemoteSection.tsx"
  - "apps/desktop/src/renderer/components/new-chat/AddRemoteProjectDialog.tsx"
  - "apps/desktop/src/renderer/components/settings/SshKeySetupDialog.tsx"
  - "apps/desktop/src/main/remote-ssh/index.ts"
  - "apps/desktop/src/main/host-platform/ssh-window.desktop.ts"
  - "apps/desktop/src/main/mcp-integrations/mcp-providers.ts"
  - "apps/host/src/assembly/builtin-ssh.ts"
  - "apps/host/src/ssh/pool.ts"
  - "packages/lizi-mcps/src/ssh/add_host.ts"
  - "packages/maker-remote-ssh/src/RemoteHost.ts"
  - "packages/maker-remote-ssh/src/hostKeys.ts"
  - "packages/maker-remote-ssh/src/sshConfig.ts"
  - "packages/maker-remote-ssh/src/sshAuthentication.ts"
  - "packages/maker-remote-ssh/src/bootstrap/installer.ts"
verified: 2026-12-31
verifiedRevision: 2af4b8ef1a640c0155c533fe2ed7119f8fa90923
---

## Before the first connection

Get the full `SHA256:` host key fingerprint from the server administrator or a trusted server console. Make sure it’s for the hostname and port you intend to use.

**Stop here if you must supply a trusted host public key in advance and automatically reject unknown or mismatched keys before user authentication.** None of the options below for ordinary SSH hosts supports that policy. Cindy uses its own trust records and doesn’t read the system’s `~/.ssh/known_hosts`. Don’t make a test connection or use `ssh_add_host` to look up a fingerprint.

Open **Settings → Remote Connection** and expand **SSH remote hosts**. If you need to compare a new fingerprint manually before authentication, use client mode as described below. The standalone desktop won’t wait for confirmation.

Cindy looks up ordinary hosts by hostname and port. In both modes, a matching fingerprint lets authentication proceed without a prompt, even if you change the alias. If you’re unsure of the mode or can’t trust an existing record, don’t connect.

## Standalone desktop

1. Click **Add** and enter the alias, hostname, port and username. For a key held by the system agent, choose **SSH agent (recommended)**. Open **Manage keys** to check and unlock your login key if necessary. **Pin to a specific key (optional)** only limits which login key the agent offers. It can’t pin the server’s host key.
2. Click **Add machine** to save the configuration and refresh the list. This doesn’t start a connection.
3. When you click **Connect** for a host with no saved fingerprint, Cindy automatically saves the fingerprint it receives and starts user authentication. There’s no fingerprint prompt to confirm or cancel. If you enable **Auto-connect**, Cindy follows the same rules at startup.
4. If the fingerprint changes, Cindy blocks the connection before authentication. Click **Review Host Key** to see the previous and new fingerprints. Choose **Keep Existing Key** if you can’t verify the change. Select **Trust New Key and Reconnect** only after a trusted source confirms the change and the full new fingerprint matches.

## Client mode (desktop connected to Cindy Host)

1. Settings shows “You can’t add, edit, or remove hosts in client mode.” Click the refresh icon to reload `~/.ssh/config` on the computer running Host. Find the configured host and click **Connect**.
2. If Cindy has no saved fingerprint, a desktop window shows the host, port and fingerprint before the first user authentication request. If the key has changed, the window shows the previous and new fingerprints before authentication.
3. Check the host, port and full fingerprint against your trusted source. If the key changed, ask the administrator why. Click **Trust Fingerprint** to save and continue only after verification. If the fingerprint differs or you can’t verify it, click **Cancel**. If you cancel or Cindy can’t get confirmation, the connection stops without sending a user authentication request or changing the trust record.

## Adding a host through the assistant

`ssh_add_host` automatically tries to connect once after saving the host. The standalone desktop trusts the first fingerprint it receives. When Host runs the tool, verify any new or changed fingerprint in the desktop window as described above. **Cancel** stops the connection attempt and leaves the host in the list.

## After connecting and troubleshooting

Once connected, choose the host and a remote working directory in a supported task.

When adding a remote project, if the window asks for access to an existing project, select the project and allow access. If you enter a new subfolder path and press Enter, the path and current listing stay in place. Click **Add project** and confirm to create the folder. Symbolic links in this list cannot be opened. Choose the actual directory instead.

For `SSH_AGENT_UNAVAILABLE`, run `ssh-add -l` in the computer's terminal to list loaded keys. [Look up an error code](/docs/en/reference/errors/)

If starting a Claude Code task reports `ENOTEMPTY (rename)`, the installer quarantines stale Claude package directories and retries the install once. Files still in use are left in the quarantine directory so existing sessions can finish. If the retry still fails, ask the administrator to check the remote runtime directory and running sessions, then retry installation from the host details. Automatic task starts can reuse the same error for up to one minute.
