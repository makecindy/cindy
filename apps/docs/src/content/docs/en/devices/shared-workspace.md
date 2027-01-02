---
title: "Work on a shared device"
description: "Choose a shared folder and model, check permissions, and recover after a disconnect."
sidebar:
  order: 4
sources:
  - "apps/desktop/src/renderer/features/device-link/DeviceSharePanel.tsx"
  - "apps/desktop/src/renderer/features/device-link/DeviceShareDraft.tsx"
  - "apps/desktop/src/main/device-link/deviceShareSessionCore.ts"
  - "apps/desktop/src/main/device-link/deviceShareWorkspaceCore.ts"
  - "apps/desktop/src/main/device-link/deviceShareCore.ts"
  - "apps/desktop/src/main/device-link/deviceShareContextCore.ts"
verified: 2026-12-31
verifiedRevision: cbc44ef16fc7d5065e58aca8c0c4bb69a6828cce
---

## Choose a device and folder

Open **Device sharing** in desktop settings. The provider selects **Invite someone**, chooses folders and a permission limit, and sends the one-time link privately. The guest selects **Join a device** and accepts the invitation. On another computer signed in to the same guest account, select **Refresh** to find synced account shares. Private invitations require the original guest identity.

When creating a task, select the shared device and project folder. If supported, enter a subfolder within that project. For a Git worktree, the subfolder must exist in the current commit. Check the device, folder and permissions before sending. The sidebar shows the device name and remote path, shortening long labels in the middle.

## Choose a model and confirm actions

You can use a local model. When the shared device supports project context, you can also use Pi or Claude Code on another computer signed in to your account. The selected model receives file contents, command output and project guidance. Cindy can read AGENTS.md, CLAUDE.md and instructions under .agents/skills inside the selected project. It does not automatically run scripts from those instructions.

Read-only mode blocks writes and commands. When confirmation is required, the guest confirms the action. On Windows and macOS both execution modes can affect files outside the folder. Grant them only to people you fully trust.

Shared commands follow the resource usage settings of the provider's computer. When its limit is reached, a command is not started and the result says so. Run it again later.

## Recover after a disconnect or account change

If the provider switches accounts, wait for the original account to come back online. Check the workspace and the last action before retrying a submission or release. The action may have completed. Another computer cannot resume a session while the computer holding it is offline.

Deleting the task or revoking the share attempts to remove clean managed worktrees while keeping their branches. Cindy keeps the worktree if the task has started a command on Windows or macOS. A child process may still be using the files after the command exits. Before cleanup, check for running processes and unsaved changes on the provider computer. If it is offline, wait until it reconnects.
