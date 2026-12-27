---
title: "Find help by error message"
description: "Search an error code, check the model or device and gather diagnostics."
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/login/LoginPage.tsx"
  - "apps/desktop/src/main/bootstrap-electron.ts"
  - "apps/desktop/src/renderer/components/settings/McpServersSection.tsx"
  - "apps/desktop/src/main/remote-agent/controller/service.ts"
  - "apps/desktop/src/main/remote-agent/controller/proxyHandle.ts"
  - "apps/desktop/src/main/remote-agent/controller/startRemote.ts"
  - "apps/desktop/src/main/maker-ipc/chatServerAgentTools.ts"
  - "packages/lizi-mcps/src/xdt-helper/groups.ts"
  - "apps/desktop/src/renderer/components/new-chat/ModelSelector.tsx"
  - "apps/desktop/src/renderer/lib/catalogRecovery.ts"
  - "apps/desktop/src/renderer/components/chat/ErrorBanner.tsx"
  - "apps/desktop/src/renderer/components/chat/errorReasonI18n.ts"
  - "apps/desktop/src/renderer/components/settings/AboutSection.tsx"
  - "apps/desktop/src/renderer/components/settings/AddProviderWizard.tsx"
  - "apps/desktop/src/main/remote-ssh/connect-failure.ts"
  - "apps/desktop/src/main/maker-ipc/botCompactRuntimeRefresh.ts"
  - "apps/desktop/src/renderer/features/bots/BotGroupRuntimeFailureNotice.tsx"
  - "apps/mobile/src/session/BotGroupRuntimeFailureNotice.tsx"
  - "apps/mobile/src/session/InlineQueueSection.tsx"
  - "apps/mobile/src/session/inputProjectionError.ts"
verified: 2026-12-26
verifiedRevision: 55b55c13da9f95ce8efc3b33b938f44cba037845
---

Copy the code from the message and search this site, or open the [error code reference](/docs/en/reference/errors/). The reference follows the desktop messages in the repository.

- **Local data unavailable.** If a startup warning says another copy of Cindy may have stopped responding, quit that copy first, then dismiss the warning to continue. If you’re already on the sign-in recovery screen, select **Retry** after the other copy quits to restore your saved sign-in. If the message doesn’t mention another copy, wait a moment and try again. You can also select **Use another account**.
- **A custom MCP server fails to connect when a task starts.** Open **External tools** in desktop settings. For HTTP 401, check the configured credentials. If the connection can use OAuth and the server requests Bearer authorization, check the OAuth token or sign in again. For HTTP 5xx, try again later. For a connection failure, check the network and server URL. The hint clears after successful initialization.
- **Remote or shared models are missing on desktop.** Open the model picker next to the message box and select the original source. Cindy retries failed reads when the connection returns. A previous model name may still appear while Cindy checks access. Select **Reload models** to try again. If the other computer is busy, you can still send a new task: Cindy keeps the message and sends it once the models load. It waits up to 2 minutes, and you can cancel. If the other computer is offline, wait for it to reconnect. If the share was removed, choose another source or ask for a new invitation.
- **A task stops because shared model access changed.** Check any files, commits, or messages the task already produced to avoid repeating completed actions. Wait for access to return or switch to an available model in the same task, then select **Retry** in the error banner.
- **A plugin engine reports that the selected model is unavailable at startup.** If **Choose another model** appears on desktop, select an available model for this task, then click **Retry** to send the original queued message. Opening the picker leaves the message in the queue.
- If Codex shows “This request exceeds the available budget.”, try again after the budget is adjusted or resets, or manually select a model connection with available budget.
- **Model returned HTTP 400** — Note the model and provider used in the task. Check the endpoint, protocol and model ID in the connection settings. Try a short text-only message in a new task. The provider's response may identify an unsupported input or invalid parameter.
- **Phone cannot find computer** — Check the account, edition, computer status and same-account control permission. [Connect a phone](/docs/en/devices/mobile/)
- **SSH key agent unavailable** — Open the remote machine's key manager and check the agent holding the selected key. [Connect an SSH host](/docs/en/devices/ssh/)
- **`LAZY_CREATE_FAILED`** — Cindy could not start the task's session. Read the message after the code. If it names an account limit, check that account's allowance or select another available connection, then retry. If your phone says that Pi timed out while resuming the task and the message is still queued, tap **Retry Send** to retry the original message at the front of the queue.

In a cloud group that supports group pictures, owners and admins can quote an image or pick one they just generated and ask the group assistant or their own buddy to set it as the group picture. If you get a Dynamic Island alert on macOS, select **Review** to open the conversation. Review the centered crop and allow the change once. On the task page, the Work Louder approval and submit keys can confirm the change only after the preview loads. Canceling or letting the request expire keeps the original picture. This is unavailable in legacy local groups or through another member’s buddy.

If the built-in group assistant reports that no model is available, the member who sent the request can check their **Execution computer** in group settings. On that computer, choose an available model or smart route in **New task**, then mention the assistant in a new topic. Existing topics can reuse their original task. If an invited buddy failed, ask its owner to check the model in buddy settings.

When you ask a buddy to post in a group and mention another buddy, a successful send confirms that the message was posted. If Cindy can’t confirm whether the other buddy started work, check the original group message for a reply or failure notice before sending it again.

If your buddy fails to reply to a group mention, open the failure notice beside your message on the computer running the buddy. If the model doesn’t support the selected reasoning effort, choose a model or reasoning effort in **buddy settings**. If you chose a model specifically for this group, use **Group runtime settings** instead. Save the change and mention the buddy again in the same topic.

If a teammate you mentioned hits a remote task limit, open the failure notice beside your group message to see which limit was reached. Ask the teammate’s owner to archive unused remote tasks, then mention the teammate again.

## Report a problem

Open **Settings → About** for the version and log directory. Reproduce the issue and note the time. In a [bug report](https://github.com/makecindy/cindy/issues/new/choose), include the OS, version, steps, expected result, exact error and relevant log lines around that time. Remove tokens, account information and private file content first.
