---
title: "Find help by error message"
description: "Search an error code, check the model or device and gather diagnostics."
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/login/LoginPage.tsx"
  - "apps/desktop/src/main/bootstrap-electron.ts"
  - "apps/desktop/src/renderer/features/device-link/refreshRemoteSessions.ts"
  - "apps/desktop/src/renderer/features/cc-agent/CCAgentSidebarUpper.tsx"
  - "apps/remote-daemon/src/edge/daemonServer.ts"
  - "packages/lizi-mcps/src/xdt-helper/host_diagnostics.ts"
  - "apps/desktop/src/renderer/components/log-support/StartupRecoveryDialogs.tsx"
  - "apps/desktop/src/main/startup-diagnostics.ts"
  - "apps/desktop/src/renderer/components/settings/McpServersSection.tsx"
  - "apps/desktop/src/main/remote-agent/controller/service.ts"
  - "apps/desktop/src/main/remote-agent/host/groupRelayLimits.ts"
  - "apps/desktop/src/shared/remoteAgentLimits.ts"
  - "apps/mobile/src/session/agentErrorI18n.ts"
  - "apps/desktop/src/main/remote-agent/host/runHost.ts"
  - "apps/desktop/src/main/remote-agent/controller/proxyHandle.ts"
  - "apps/desktop/src/main/remote-agent/controller/startRemote.ts"
  - "apps/desktop/src/main/maker-ipc/chatServerAgentTools.ts"
  - "packages/lizi-mcps/src/xdt-helper/groups.ts"
  - "apps/desktop/src/renderer/components/new-chat/ModelSelector.tsx"
  - "apps/desktop/src/renderer/lib/catalogRecovery.ts"
  - "apps/desktop/src/renderer/features/cc-agent/CCAgentSidebarUpper.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/RemoteTaskReadDetails.tsx"
  - "apps/desktop/src/renderer/features/device-link/remoteTaskReads.ts"
  - "apps/desktop/src/renderer/components/chat/ErrorBanner.tsx"
  - "apps/desktop/src/main/maker-ipc/companionRequestTooLargeRecovery.ts"
  - "packages/maker-shared/src/contextOverflowError.ts"
  - "apps/desktop/src/renderer/components/chat/errorReasonI18n.ts"
  - "apps/desktop/src/renderer/components/settings/AboutSection.tsx"
  - "apps/desktop/src/renderer/components/settings/AddProviderWizard.tsx"
  - "apps/desktop/src/main/remote-ssh/connect-failure.ts"
  - "apps/desktop/src/main/maker-ipc/botCompactRuntimeRefresh.ts"
  - "apps/desktop/src/renderer/features/bots/BotGroupRuntimeFailureNotice.tsx"
  - "apps/mobile/src/session/BotGroupRuntimeFailureNotice.tsx"
  - "apps/mobile/src/session/InlineQueueSection.tsx"
  - "apps/mobile/src/session/inputProjectionError.ts"
  - "apps/desktop/src/renderer/features/bots/BotHomeComputerSetting.tsx"
  - "apps/desktop/src/renderer/features/bots/CompanionShadowBanner.tsx"
  - "apps/desktop/src/renderer/features/bots/CloudCompanionOfflineView.tsx"
  - "apps/desktop/src/main/companion-cloud/runtime.ts"
  - "apps/desktop/src/main/maker-ipc/contextOverflowRollover.ts"
verified: 2026-12-29
verifiedRevision: 02b3a2549530582f4da611e1c3deebbef7179afc
---

Copy the code from the message and search this site, or open the [error code reference](/docs/en/reference/errors/). The reference follows the desktop messages in the repository.

- **Local data unavailable.** If a startup warning says another copy of Cindy may have stopped responding, quit that copy first, then dismiss the warning to continue. If you’re already on the sign-in recovery screen, select **Retry** after the other copy quits to restore your saved sign-in. If the message doesn’t mention another copy, wait a moment and try again. You can also select **Use another account**.
- **A custom MCP server fails to connect when a task starts.** Open **External tools** in desktop settings. For HTTP 401, check the configured credentials. If the connection can use OAuth and the server requests Bearer authorization, check the OAuth token or sign in again. For HTTP 5xx, try again later. For a connection failure, check the network and server URL. The hint clears after successful initialization.
- **Remote or shared models are missing on desktop.** Open the model picker next to the message box and select the original source. Cindy retries failed reads when the connection returns. A previous model name may still appear while Cindy checks access. Select **Reload models** to try again. If the other computer is busy, you can still send a new task: Cindy keeps the message and sends it once the models load. It waits up to 2 minutes, and you can cancel. If the other computer is offline, wait for it to reconnect. If the share was removed, choose another source or ask for a new invitation.
- **Too many relayed sessions on a shared model.** Your devices share one relay allowance for each invitation. If too many sessions are running, close any you no longer need. If you started too many sessions in a short time, try again later. You can keep using existing sessions. Update Cindy so new sessions can connect directly to the computer running them.
- **This computer has no usable buddy model after a handover.** Open settings from the prompt and set the default buddy model under **Providers → Smart routing**. Cindy will retry automatically.
- **A task stops because shared model access changed.** Check any files, commits, or messages the task already produced to avoid repeating completed actions. Wait for access to return or switch to an available model in the same task, then select **Retry** in the error banner. With a smart model or smart provider, if your message has not reached the other computer yet, Cindy switches to another available source. If there is none, it waits and sends the message when the share is available again.
- **A Codex task says the message may already have run.** Cindy handed the message to Codex but never got a reply, so it does not send it again and does not offer **Retry**. Check your files or commits for changes first. To run it again, copy the original message and send it as a new one, adding any attachments again.
- **Pi or a plugin engine reports that the selected model is unavailable at startup.** If **Choose another model** appears on desktop, select an available model for this task, then click **Retry** to send the original queued message. Opening the picker leaves the message in the queue.
- If Codex shows “This request exceeds the available budget.”, try again after the budget is adjusted or resets, or manually select a model connection with available budget.
- **Codex says your account does not have access to this model.** Check which account the task uses. Verify model access with the provider or switch to a model that account can use and retry. HTTP 403 alone cannot tell you whether the provider has removed a model.
- **A Pi buddy hits the local request size limit after reading images.** On the computer running the buddy, open the original conversation and select **Compact and resume buddy**. Cindy compacts the context or rebuilds it from text if needed. You keep the same buddy and queued messages. If the request is still too large, shorten your message or remove large attachments before trying again.
- **The engine couldn’t read a file or media in the conversation.** On the computer running the session, send a text-only message such as “Summarize the work so far.” If the error persists, start a new session and check that the file opens before attaching it again.
- **Model returned HTTP 400** — Note the model and provider used in the task. Check the endpoint, protocol and model ID in the connection settings. Try a short text-only message in a new task. The provider's response may identify an unsupported input or invalid parameter.
- **The computer is online but its sessions won’t load.** In the desktop sidebar, select **View details** in the warning to see the read result, the last successful read (if any), and suggested steps for each device. A timeout alone doesn’t identify the cause. Check both computers’ network connections and try again later. Cindy confirms recovery once it reads the session list successfully.
- **Phone cannot find computer** — Check the account, edition, computer status and same-account control permission. [Connect a phone](/docs/en/devices/mobile/)
- **SSH key agent unavailable** — Open the remote machine's key manager and check the agent holding the selected key. [Connect an SSH host](/docs/en/devices/ssh/)
- **`LAZY_CREATE_FAILED`** — Cindy could not start the task's session. Read the message after the code. If it names an account limit, check that account's allowance or select another available connection, then retry. If your phone says that Pi timed out while resuming the task and the message is still queued, tap **Retry Send** to retry the original message at the front of the queue.

In a cloud group that supports group pictures, owners and admins can quote an image or pick one they just generated and ask the group assistant or their own buddy to set it as the group picture. If you get a Dynamic Island alert on macOS, select **Review** to open the conversation. Review the centered crop and allow the change once. On the task page, the Work Louder approval and submit keys can confirm the change only after the preview loads. Canceling or letting the request expire keeps the original picture. This is unavailable in legacy local groups or through another member’s buddy.

If the built-in group assistant reports that no model is available, the member who sent the request can check their **Execution computer** in group settings. On that computer, choose an available model or smart route in **New task**, then mention the assistant in a new topic. Existing topics can reuse their original task. If an invited buddy failed, ask its owner to check the model in buddy settings.

When you ask a buddy to post in a group and mention another buddy, a successful send confirms that the message was posted. If Cindy can’t confirm whether the other buddy started work, check the original group message for a reply or failure notice before sending it again.

If your buddy fails to reply to a group mention, open the failure notice beside your message on the computer running the buddy. If the model doesn’t support the selected reasoning effort, choose a model or reasoning effort in **buddy settings**. If you chose a model specifically for this group, use **Group runtime settings** instead. Save the change and mention the buddy again in the same topic.

If a teammate you mentioned hits a remote task limit, open the failure notice beside your group message to see which limit was reached. Ask the teammate’s owner to archive unused remote tasks, then mention the teammate again.

## Device online but tasks fail to load

**Online** reflects the last status received by the device list. **Direct** describes the connection path. The task list may still show previously loaded data.

1. Note the time of the failure, the target device and both versions under **Settings → About**. Check the device and connection under **Settings → Remote Connection**. Mark anything you cannot verify on the other computer as unknown.
2. If you see “Cindy isn’t running on that computer. Open it there.”, open Cindy on the target computer. Otherwise, check whether the main Cindy app is running or updating on the target. [Cindy Remote Desktop](/docs/en/devices/remote-desktop/) in the Windows system tray can wait for connections independently. Ordinary task reads still need the main app. Restarting or turning off Remote Desktop interrupts the current session. Check who is connected before deciding to proceed.
3. Start with the log directory under **Settings → About** on the controlling computer. Match the task read and connection records by device and time. For that read, `CINDY_UPSTREAM_DISCONNECTED` indicates a lost connection to the main app and `CINDY_APP_UPGRADING` indicates an app update. A timeout alone leaves the cause unknown.
4. Once the main app reconnects, load tasks from that device again. Confirm recovery with a successful new read. A disappearing banner, an offline device or a change after a restart cannot establish recovery or the cause.

When asking AI for help, use `list_machines` to check device responsiveness and tell an app that isn’t running apart from other connection failures. With authorization, `read_host_logs` returns the redacted tail of the main log on this computer or an online computer on the same account. It does not provide a complete record of the independent standby service. Share only relevant timestamps and error codes. Remove credentials, account details, paths and task content.

## Cindy exited unexpectedly on Windows

Open **Windows Logs → Application** in Event Viewer. Check the time when Cindy froze or disappeared. A matching Application Hang or AppHangB1 record for Cindy means the app stopped responding. The last heartbeat alone cannot tell you why.

Select **Diagnose problem** in the startup dialog to review the exit details and redacted logs. You can add the time of the freeze and what you were doing before deciding whether to send the draft.

## Report a problem

Open **Settings → About** for the version and log directory. Reproduce the issue and note the time. In a [bug report](https://github.com/makecindy/cindy/issues/new/choose), include the OS, version, steps, expected result, exact error and relevant log lines around that time. Remove tokens, account information and private file content first.
