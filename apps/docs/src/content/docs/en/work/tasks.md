---
title: "Work in a project"
description: "Choose a folder, isolate changes and continue in the same task."
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/features/cc-agent/CCAgentSidebarUpper.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/BulkSettingsDialog.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/lib/bulkSessionSettings.ts"
  - "apps/desktop/src/renderer/features/bots/BotDmThreadHost.tsx"
  - "apps/desktop/src/renderer/features/bots/BotHomeComputerSetting.tsx"
  - "apps/desktop/src/renderer/features/bots/CloudCompanionOfflineView.tsx"
  - "apps/desktop/src/renderer/features/bots/CompanionDecisionCard.tsx"
  - "apps/desktop/src/renderer/features/bots/CompanionDecisionPanel.tsx"
  - "apps/desktop/src/renderer/features/bots/CompanionShadowBanner.tsx"
  - "apps/desktop/src/renderer/features/bots/RemoteBotSessionView.tsx"
  - "apps/desktop/src/renderer/features/bots/companionHomeNotice.ts"
  - "apps/desktop/src/renderer/features/bots/BotGroupChatView.tsx"
  - "apps/desktop/src/renderer/features/bots/BotGroupTimelineItem.tsx"
  - "apps/desktop/src/renderer/features/bots/botGroupOutbox.ts"
  - "apps/desktop/src/renderer/components/chat/MessageActionBar.tsx"
  - "apps/desktop/src/renderer/components/chat/BotStartedTasks.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/EmptyProjectsDialog.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/AddFolderAsProject.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/lib/projectGrouping.ts"
  - "apps/desktop/src/renderer/features/right-sidebar/plugins/review"
  - "apps/desktop/src/renderer/features/right-sidebar/RightSidebarShell.tsx"
  - "apps/desktop/src/renderer/features/right-sidebar/lib/closedTabs.ts"
  - "apps/desktop/src/renderer/features/right-sidebar/lib/reopenClosedSidebarTab.ts"
  - "apps/desktop/src/shared/appShortcuts.ts"
  - "apps/desktop/src/main/git-review/commitOpsCore.ts"
  - "apps/desktop/src/renderer/lib/commitFailurePrompt.ts"
  - "apps/desktop/src/renderer/features/right-sidebar/plugins/review/ReviewRepoSelector.tsx"
  - "apps/desktop/src/main/git-review/multiRepoCore.ts"
  - "apps/desktop/src/main/git-review/ipc.ts"
  - "apps/desktop/src/renderer/features/cc-agent/CCAgentSessionView.tsx"
  - "apps/desktop/src/renderer/components/settings/BotRotationSettingsCard.tsx"
  - "apps/desktop/src/main/localDb/ipc/botCanonicalRotationCore.ts"
  - "apps/desktop/src/main/maker-ipc/memoryTidyChangesCore.ts"
  - "apps/desktop/src/main/maker-ipc/globalMemoryTidy.ts"
  - "apps/desktop/src/renderer/components/settings/MemorySection.tsx"
  - "apps/desktop/src/renderer/components/settings/MemoryTidyRunDiff.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx"
  - "apps/desktop/src/renderer/state/newMakerDraft.ts"
  - "apps/desktop/src/renderer/features/bots/TeammatesSection.tsx"
  - "apps/desktop/src/renderer/features/bots/useRemoteBots.ts"
  - "apps/desktop/src/renderer/features/bots/remoteBotRoster.ts"
  - "apps/desktop/src/main/localDb/ipc/botRemoteResourceProvider.ts"
  - "apps/desktop/src/main/localDb/ipc/botRemoteResourceProjection.ts"
  - "apps/desktop/src/main/worktree/projectCheckoutCore.ts"
  - "apps/desktop/src/main/worktree/WorktreeManager.ts"
  - "apps/desktop/src/main/worktree/checkoutAdviceCore.ts"
  - "apps/desktop/src/main/worktree/checkout.ts"
  - "apps/desktop/src/main/worktree/checkoutCore.ts"
  - "apps/desktop/src/main/worktree/hibernateWorktreeCore.ts"
  - "apps/desktop/src/main/maker-ipc/workingDirectoryPreflight.ts"
  - "apps/desktop/src/main/hook-control/session-runner.ts"
  - "apps/desktop/src/main/localDb/completeSessionsCore.ts"
  - "apps/desktop/src/main/mcp-integrations/idleImWorktrees.ts"
  - "apps/desktop/src/renderer/components/chat/SystemCard.tsx"
  - "apps/desktop/src/main/maker-ipc/agentHandoff.ts"
  - "apps/desktop/src/main/maker-ipc/chatExecutionSettlement.ts"
  - "apps/desktop/src/main/maker-ipc/chatServerMediaCore.ts"
  - "apps/mobile/src/session/InlineQueueSection.tsx"
  - "apps/mobile/src/session/inputProjectionError.ts"
  - "packages/maker-shared/src/agentInputProjection.ts"
  - "apps/mobile/src/session/AutoContinueNotice.tsx"
  - "apps/mobile/app/sessions/new.tsx"
  - "apps/mobile/src/session/WorktreeBranchSheet.ios.tsx"
  - "apps/mobile/src/session/WorktreeBranchSheet.tsx"
  - "apps/mobile/src/session/useNewSessionWorktreeSync.ts"
  - "apps/mobile/src/session/prepareNewSessionCreation.ts"
  - "apps/desktop/src/renderer/components/chat/PendingQueueBubble.tsx"
  - "apps/desktop/src/renderer/lib/makerChatStore.ts"
  - "apps/mobile/src/session/durableOutboxDelivery.ts"
  - "apps/mobile/src/session/useSessionListActions.ts"
  - "packages/maker-shared/src/liveTaskPriority.ts"
  - "apps/mobile/src/session/offlineInboxIntents.ts"
  - "apps/mobile/src/session/useOfflineInboxReplayNotice.ts"
  - "apps/desktop/src/renderer/components/chat/MessageStream.tsx"
  - "apps/desktop/src/renderer/components/chat/AssistantMessage.tsx"
  - "apps/desktop/src/renderer/components/chat/ProgressDisclosure.tsx"
  - "apps/desktop/src/renderer/components/chat/useFileChipContextMenu.tsx"
  - "apps/desktop/src/renderer/components/chat/UserMessage.tsx"
  - "apps/desktop/src/renderer/components/chat/AgentMessage.tsx"
  - "apps/desktop/src/renderer/components/settings/ChatLayoutSettings.tsx"
  - "apps/desktop/src/renderer/components/chat/GeneratedFilesCard.tsx"
  - "apps/desktop/src/renderer/components/chat/AgentActionRow.tsx"
  - "apps/desktop/src/renderer/components/chat/TurnChangesCard.tsx"
  - "apps/desktop/src/renderer/components/chat/UserMessageImageLink.tsx"
  - "apps/desktop/src/main/cindy-brain/fileOpenerSlot.ts"
  - "apps/desktop/src/main/bootstrap-electron.ts"
  - "apps/desktop/src/renderer/components/chat/ErrorBanner.tsx"
  - "apps/desktop/src/main/maker-ipc/sessionRuntimeSelectionApply.ts"
  - "apps/desktop/src/renderer/components/new-chat/WorktreeChipsRow.tsx"
  - "apps/desktop/src/renderer/components/new-chat/BranchWorkspaceSubpanes.tsx"
  - "apps/desktop/src/renderer/components/status/WorktreeStorageChip.tsx"
  - "apps/desktop/src/main/goal-host/controller.ts"
  - "apps/desktop/src/renderer/components/chat/MessageSourceLabels.tsx"
  - "apps/mobile/src/session/MessageRenderer.tsx"
  - "apps/mobile/src/session/AgentMessageView.tsx"
  - "apps/mobile/src/settings/ReadingAppearanceSettings.tsx"
  - "apps/host/src/agent/wave4/taskSendCore.ts"
  - "apps/host/src/device-link/taskCopyPeerAttachmentCore.ts"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/TaskMoveDialog.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/TaskMoveBanner.tsx"
  - "apps/host/src/agent/wave4/taskCopyCore.ts"
  - "apps/host/src/agent/wave4/taskWaitingCore.ts"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/TaskMoveSubmenu.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/runningTaskMove.ts"
  - "apps/desktop/src/renderer/features/cc-agent/PendingTaskMoveChip.tsx"
  - "apps/desktop/src/main/task-migration/service.ts"
  - "apps/desktop/src/renderer/components/chat/errorReasonI18n.ts"
  - "apps/desktop/src/main/task-migration/moveBindings.ts"
  - "apps/desktop/src/main/worktree/sessionUnmergedCore.ts"
  - "apps/desktop/src/renderer/components/chat/WorktreeCheckoutNotice.tsx"
  - "apps/desktop/src/renderer/components/chat/WorktreeDependenciesBanner.tsx"
  - "apps/desktop/src/main/worktree/dependencyPrepCore.ts"
  - "apps/desktop/src/renderer/components/chat/WorktreeRestoreBanner.tsx"
  - "apps/mobile/src/session/WorktreeRestoreBanner.tsx"
  - "apps/desktop/help-knowledge/voice-input.md"
  - "docs/faq.md"
  - "packages/maker-core/src/agents/acp/session.ts"
  - "apps/desktop/src/renderer/components/chat/SystemCard.tsx"
  - "packages/maker-core/src/agents/claude-code/index.ts"
  - "packages/maker-core/src/agents/codex/index.ts"
  - "packages/maker-core/src/agents/claude-code/translator.ts"
  - "apps/mobile/src/session/ComposerPalettePanel.tsx"
  - "apps/mobile/src/session/useAtResourcePalette.ts"
  - "apps/desktop/src/renderer/features/cc-agent/lib/bulkArchiveUndo.ts"
  - "apps/desktop/src/renderer/features/cc-agent/hooks/useBulkSessionArchive.ts"
  - "apps/desktop/src/renderer/features/cc-agent/hooks/useSessionGroupArchive.ts"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/SessionShareExportDialog.tsx"
  - "apps/desktop/src/renderer/lib/sessionMarkdownExport.ts"
  - "apps/desktop/src/main/sessionMarkdownSave.ts"
  - "apps/desktop/src/shared/sessionMarkdownFileName.ts"
verified: 2026-12-31
verifiedRevision: 67b245a2283bc8b05c34e6f3fcdbd201b85ab8f3
---

1. Start a task and select the project folder containing your files. Name the file and describe the result you want.
2. Open the branch menu in a Git project. Turn off **New separate copy** to use the current directory and its uncommitted edits. Turn it on to select a local branch or a remote branch fetched on this computer, such as `origin/feature/example`. On a phone, check **worktree**, then tap the branch name on the left.
3. Review the result in the task and send follow-up instructions there. For work with several steps, give a completion condition, such as “continue until these three tests pass”.

For long-running work across projects, see [Coordinate tasks across projects](/docs/en/work/parallel-tasks/) to learn how to report results, review them and take over unfinished work.

On desktop, **Save and switch** stops before stashing changes in the parent repository if a submodule has uncommitted changes or untracked files. Handle those files in the submodule and try again.

On desktop, the input box is centered by default in a new chat. To keep it at the bottom before and after sending your first message, choose **Bottom** under **Settings → Appearance → New chat input position**. Task suggestions or setup instructions appear above the input box. Scroll to see them in a smaller window.

When starting a local task on desktop, Cindy remembers the model you choose. If the saved model is unavailable, choose another available model below the input box to update the default for future tasks. When selecting a model from Recent, its historical reasoning effort applies only to the current task.

### Choose where desktop engines are stored

Before the first download, you can choose a shared folder for Claude Code and Codex or keep the default. To change or reset it later, open **Settings → About** and restart the app after making your choice. Existing files stay in place. Missing engines download again in the selected folder.

If the app can’t verify the custom folder or engine file, the task won’t start. If the drive is disconnected or the folder has been replaced, reconnect the original drive or choose a new empty folder in **Settings → About**, then restart the app.

### Choose when to create a separate copy

When you turn on a separate copy on desktop or mobile, Cindy defaults to **On demand** if the computer and engine support it. To prepare the copy up front, select **Immediately** in the branch menu. On a phone, this menu is called **Branch and workspace**.

- **On demand** lets you ask about code first. Cindy reads files only at the commit selected when you start the session. Before checkout, you can also ask for local history, changed files and local branches containing that commit or any of its ancestors. For edits, builds or tests, Cindy checks out that same commit in an isolated workspace and continues your request. The copy excludes uncommitted changes from the main folder.
- **Immediately** prepares the copy before you start. Choose this if you want to pick files with `@` from the start. Both options respect the selected sparse checkout profile when creating the copy.

The permission selector shows **Read-only snapshot** while a task uses the snapshot. The browser can only read approved documentation sites, and desktop tools are unavailable. If the snapshot blocks a URL, Cindy can tell you that the request never reached the site. The selected permission mode takes effect after Cindy checks out an isolated copy.

For local desktop tasks, the chat shows the reserved workspace and branch names while checkout is pending. The branch is created at checkout. Until then, plugin calls and external access are limited. A missing tool during this stage cannot diagnose plugin installation, authorization, or gateway health.

If Git checkout fails in the background, Cindy blocks the next local turn in the incomplete copy even if its folder still exists. If the desktop banner says Git cannot read a required object, fetch the missing objects into the local repository before retrying. Check that Git can check out the selected branch locally. If sending again still fails, save any changes in the original copy, then start a new task with **New separate copy** turned on.

In local Claude Code, Codex and Pi tasks, you can ask Cindy to “use the plugin to look up local request history” or “click 7 in the open Calculator app.” For external reads, Cindy tries approved project queries first. If the snapshot can’t handle your request, ask Cindy to “check out an isolated copy and continue” in the same task. No file edit or Git commit is required. Switching to Auto leaves the snapshot in place.

For an external query over SSH or another tool in a local Claude Code or Codex task, select **Insert checkout request** when it appears in the pending checkout notice. Review the draft, add the query if needed, and send it.

Local Claude Code and Codex tasks ask you to confirm checkout. Confirmation only prepares the copy. Declining or cancelling keeps the snapshot read-only. After checkout, Cindy continues the request at the same commit in the same task, with the same project and chat history. Commands, network access, plugin calls and desktop actions still follow tool and operating system permissions.

If Claude Code, Codex or Pi reports that a GitHub query is unavailable, check the query arguments and make sure the cindy-github plugin is installed, enabled and authorized.

When you select a subfolder of a Git repository on desktop, Cindy uses the selected folder directly by default. If the folder contains several repositories, select the root of the one you want to edit and turn on **New separate copy** to isolate your changes. Turning this on for a subfolder creates a copy of the enclosing repository with only the contents of the selected commit.

The desktop and mobile apps each remember your choice for the project. For remote work, each app keeps separate preferences per computer and uses the remote computer’s default for a repository root until you choose a mode for that project. If past checkouts were slow, the menu recommends creating the copy on demand. Read-only queries work with Claude Code, Codex and Pi on the computer running the session. Other engines and older hosts prepare the isolated copy up front. If preparation fails, check the project folder and available disk space, then resend.

With automatic cleanup enabled, an idle worktree used by one session may hibernate after the selected period. Cindy keeps copies with uncommitted changes, active or queued work, pending replies, automations or other sessions using them. It also skips large file backups that would leave little space to reclaim. Send another message to restore the copy.

**Done** still archives ordinary sessions under the existing rules. Open an archived session and send a message to resume it. Cindy attempts to restore the workspace first. You can also change the model or provider while the session is archived. It stays archived, and your choice takes effect with the next message. If recovery fails, follow the recovery prompt and retry. If an archived session had handed work to another session on the same computer, Cindy restores it when the result comes back, handles the result quietly, and archives it again. It stays in the list if something needs your attention.

After archiving a group or multiple selected sessions in the desktop sidebar, the notice offers an **Undo** button for 8 seconds to restore only the sessions archived in that batch; sessions already restored, deleted, or archived again stay unchanged.

If an automation attached to a session will run again within 10 minutes, a new result first stays in **Working** in the inbox. The session moves to **Pending** if that run does not start on time. If a run fails or needs your answer, the session moves to **Pending** right away.

When an automation starts running, the session moves to **Working**. After the run, a session with a result you haven’t handled returns to its place in **Pending**, or moves up if there is a new result. If the run needs your answer, the session moves to **Pending** right away. Your phone and computer use the same order.

In your phone’s inbox, swipe left on a pinned session, a session linked to a chat, or one with an active automation and tap **Done**. If the computer has newer activity, Cindy refreshes the list, keeps the session open and leaves new replies unread. A brief notice appears at the bottom of the list. Review the updates and tap **Done** again if you’re finished.

You can also tap **Done** while disconnected. When you reconnect, Cindy keeps sessions with new activity open. If several sessions have updates, the notice shows the total.

On desktop, the red dot on the branch control can also appear when a project has many local branches. **Direct clean** lists worktrees and can be empty in that case. Snoozing the red dot for seven days applies to the selected repository.

In an open desktop task, the storage indicator below the message box shows background estimates of used and reclaimable space. It shows **Not estimated** until a result is available. Hover over the indicator to see when space was estimated, or refresh from the panel to prioritize a new estimate. Low-disk warnings use available disk space.

For independent pieces of work, ask Cindy to create Workers and give each a scope. Open a Worker's task to see progress or add a request. With the GitHub or GitLab plugin connected, you can also ask Cindy to follow a particular PR or MR.

On desktop or mobile, open **Settings → Appearance → Worker reports** and select **One line** to show only the sender row for each report. Failed reports still show a red warning. Select the sender to expand or collapse the full report. Choose **Preview** to restore the default. Each device saves its own choice.

On the computer you assign work from, open **Settings → General → Collaboration → Default model for remote Workers**. Choose a model and reasoning effort in the same picker. New Workers sent to other computers use these defaults, including when Cindy assigns the work. The computer running each Worker chooses the provider. Existing tasks stay as they are, and you can override the model for a single assignment. Select **Automatic** to clear the default.

When you archive a remote Worker, it keeps its team slot until Cindy can confirm that the run has stopped on the computer providing the model under the same account. If the computer running the Worker has turned off control, open **Settings → Remote Connection → My devices** there. Find the provider computer named in the message and check **I can → Control it**. If access was denied, check remote control permissions on the provider computer. If the account changed on the computer running the Worker, check that both computers use the same account. Retry archiving once access is restored. If the Worker is starting or still running, try again later.

If your phone says the selected computer has no available engine, install an engine on that computer, restart Cindy there, and tap **Retry** in the task. If you already returned to the home screen, reopen **New session**, check the saved message and computer, and tap Send.

### Set up dependencies automatically

A new separate copy never copies or shares `node_modules` from the main directory. If the project root has a `package.json` and a pnpm, npm, Yarn or Bun lockfile, Cindy can install dependencies in the background. Your task doesn’t wait for it.

Before the first setup for a project, a card above the input shows the command and the project’s install scripts. Nothing runs until you select **Allow and set up**. Select **Not this time** to skip it. Your approval is stored only on this computer, under the current account. Later copies are set up automatically while the command, lockfile, package manager configuration, install scripts and files those scripts call directly stay the same. If any of them change, Cindy asks again. Other files that those files load aren’t checked.

You can select **Cancel** during setup. If setup fails or is canceled, the copy stays, your task can continue, and you can select **Retry**. Automations and tasks started from a phone or chat only use an existing approval. Without one, they continue without installing.

Cindy doesn’t guess when a project has lockfiles for several package managers and `packageManager` in `package.json` doesn’t name one. Copies that use a sparse checkout profile aren’t set up automatically either.

## Request changes from Review

In a writable desktop task, open **Review** in the right sidebar and expand a file. Click a line number to add a comment. To quote a selection, select code within one side of a diff hunk, then click a line number in the selection. Use the old file for deletions and the new file for additions.

Add comments across files and edit or remove them below the diff. **Send comments** sends one message to the current task and leaves your chat draft intact. Uncheck **Clear after sending** to keep the comments. If sending fails, check the task and retry. Comments stay in this window until cleared or the window reloads.

## Reopen a closed right sidebar tab

On desktop, press **Cmd+Shift+T** on macOS or **Ctrl+Shift+T** on Windows and Linux to reopen the most recently closed browser, file, media preview, or review tab in the current task. Press it repeatedly to restore up to 10 recently closed tabs in reverse order. If the right sidebar is collapsed and a closed tab is available, Cindy expands the sidebar and restores it. In group chats, this shortcut still toggles the topic list. You can change the shortcut in **Settings > Keyboard Shortcuts**.

## Continue a project task from chat

Select **Done** in the inbox to move a task linked to a chat to **Processed**. Ask a follow-up in the same conversation to continue with the same task and workspace. You can also select **Restore session** in **Processed**. To end the conversation, choose **Archive**. Your next message will start a new task.

When an official bot connects to a Git project, local Claude Code, Codex and Pi can start with read-only queries. To edit the project, Cindy prepares a separate worktree and continues in the same task. If preparation fails, Cindy leaves the project unchanged. Resend your request to retry. With ACP or a remote engine, Cindy prepares the worktree up front.

If you switch from chat to the same session on desktop or mobile while the Git project is still read-only, Cindy prepares a separate worktree when you send a message there. Opening the session alone does not create a worktree.

If you enable automatic worktree cleanup, processed tasks may hibernate after your chosen idle period. Cindy only frees a worktree that is unshared, has no uncommitted changes and can be restored. Your next chat message, or switching the task to another engine, triggers restoration. If that fails, Cindy stops and keeps the recovery data.

## Inspect plugin engine context

In an ACP plugin engine task, send `/context` and expand **Context usage**. **Text estimates** shows text Cindy sent and can see, including instructions, tool declarations received from Cindy, and conversation text. The engine reports window usage separately when it supports that reporting.

An em dash in cache usage means the engine supplied an incomplete cache receipt. An explicitly reported zero can still appear as a 0% hit rate.

## Switch models within a task

Select a model beside the message box and send your next message. If the engine changes, select the switch notice in the conversation to inspect the handoff. If a work log count appears, select the heading below it for details. When you switch back, the notice distinguishes a resumed session with updates from one with condensed updates. You can still scroll up to read the original messages.

On desktop, if Cindy can’t verify how much context your Pi task uses, your message stays in the queue. Cindy can’t confirm that the context fits the target model. The notice identifies the current and target models when their names are available. Click **Select a model and provider** and choose the original model or one with an equally large or larger context window. Retry the queued message when you’re ready. To use a smaller window, start a new task. A buddy’s main conversation is a long-lived shared session, so starting a new task is not a workaround; open buddy settings and choose **Restart buddy** to rebuild the context (conversation history and pending messages are kept, and the failed pending model switch is cleared), then choose an available model or one with a smaller context window and send again.

When you choose a model on your phone or desktop for an existing remote Claude Code session, the picker marks a model or favorite row as having an unverified context window if the remote catalog is out of date or Cindy can’t verify the window. On those unverified rows, it also shows both Cindy versions when the session host and the computer providing the model are online and report different versions. Models with verified context windows do not show version differences in the picker. You can still select a model with an unverified window, but the switch may fail when you send a message.

If sending fails after you switch remote models across devices, check the queue notice. For context window errors, mobile and desktop also show any known version difference. If the remote catalog is out of date, wait for it to refresh before retrying. If Cindy can’t check the catalog or verify the target model’s context window, tap **Change Model** on your phone or click **Select a model and provider** on desktop. Select the previous model or one with a verified context window. If the message is still queued, tap **Retry Send** on your phone or click **Retry** on desktop. Retrying without changing models repeats the same selection.

If a model reaches its usage limit on your phone, the notice may show an automatic retry time. Wait until then or tap **Cancel Auto-Retry** to stop this retry. Tap the heading to see error details, retry manually, or open diagnostics.

To use another model, tap **Change Model**, choose an available model, then tap **Retry Send**. Opening the picker alone does not resend your message. If the notice offers a specific replacement model, tapping that option switches models and attempts to continue.

On your phone, if a route switch fails, expand the error in the picker to see why each source was unavailable. If later messages are paused while the current session waits for an automatic retry, you can resume the queue separately.

- If creating a session or sending a message fails, follow the prompt to retry, change models, or edit the message. You can delete a saved message from its More menu. After a brief disconnection, Cindy tries to recover automatically. If delivery is still unconfirmed, tap **Retry** once. Cindy checks the delivery status and resends the original message if needed.
- When a `/` or `@` list loads only partly, you can still select available items. For a temporary failure, tap **Retry**. If your phone says it can’t search the folder, open a session in a project folder you’ve already added and type `@` there.
- If an attachment preview fails, check the computer connection, file location, or access permissions and try fetching it again.
- Tap **View automation** on a failure notice to check recent runs. If you didn’t receive confirmation after tapping **Run now**, check whether the automation started before running it again.

If Claude Code says the current sign-in can’t resume the session, switch back to the original account or API key on the computer running the task, then retry. If the message appeared after you moved the task to another computer, you can also choose **Switch back** on desktop to continue on the original one. To keep the current sign-in, choose **Continue in a copy with this account**. After you confirm, the copy sends the earlier conversation with the current account and the original task stays unchanged. You can also start a new task. Cindy won’t automatically forward the message to another account.

## Change settings for multiple tasks

1. In the desktop sidebar, hold Shift and click a task. Click other tasks to adjust the selection, or choose **Select all visible sessions**.
2. Choose **Edit session settings**. Select **Change permission mode**, **Change agent and model**, or both. Leave the second option unchecked to keep each task’s agent and model.
3. Choose **Preview changes** and check which tasks will gain permissions. Choose **Apply changes**. Granting full access requires a second confirmation.

Check the result for each task. For running tasks, wait until they finish and select them again. If an agent switch is **Pending**, the batch leaves permissions unchanged. Change permissions separately after the switch takes effect on the next message. If the model changed but the permission update was not confirmed, check the task’s current permissions before retrying.

## Continue after a Codex compaction request exceeds the proxy limit

For local tasks on desktop, Cindy can try summary compaction or rebuild the context from saved history when a Codex remote compaction request exceeds the local proxy limit. If recovery fails, the notice shows the request size and the limit. A `>` before a number means the actual size exceeded that value.

Click **Continue session** or send a message in the same task describing what remains to check. You can still read the original conversation. The rebuilt context may omit media and long tool results.

## Compact a plugin engine’s context

For an idle plugin-engine (ACP) task that uses a shared model or an engine running on another computer, click the context ring or type `/compact` on desktop. The engine compacts the original session when it supports the command. Leave out any extra instructions.

## Find changes that are not merged yet

On desktop, the task list shows **Unmerged** next to the time when a local task with its own worktree has no linked pull request and still has uncommitted changes, or commits that are not in the target main branch. The label stays after you archive the task. Hover over the task to see which of the two applies.

Cindy only compares Git records already on this computer and never goes online for this check. After your changes are merged on a site such as GitHub, fetch the latest code in the project and the label goes away shortly after. Squash merges are recognized. When Cindy cannot tell, it shows no label.

The label is on by default. To hide it, open **Sidebar settings** and clear **Unmerged** under **Session info**. Cindy then stops checking these changes for the task list.

## Merge task commits locally

In desktop branch review for a local worktree task, select a local target independently of the comparison branch. Preview the commit and file counts, then confirm the fast-forward. Uncommitted edits stay in the task. Nothing is pushed and the worktree is retained.

If the target has pending edits or a Git operation in progress, handle those first and preview again. Diverged branches require a manual merge or rebase.

## Hand off a failed commit to the Agent

When a commit from the desktop Review tab is rejected by a pre-commit check or Git hook, the failure notice shows the reason and offers **Fix with Agent**. Selecting it adds the condensed, redacted output to the current task’s composer without sending it, keeping any existing draft and attachments so you can review before sending.

## Switch repositories in a multi-repository folder

In a local desktop task whose project folder isn’t a Git or SVN repository itself, Cindy scans up to two levels below it for Git repositories. When two or more repositories are available, a repository selector appears at the top of **Review** (when only one is found and the task isn’t working in another repository, **Review** opens it directly without a selector). Each item shows the relative path, branch and changed file count when available, with a notice if the scan reached its limit or timed out.

Before you manually pick a repository, if the task is already working in a worktree, deeper directory or another repository outside the scanned list, **Review** keeps following it and pins **Current task repository** (with name and branch) at the top of the selector so you can switch away and back at any time. Diffs, commit history, branch comparison, previews, opening files, staging, discarding, committing and pushing all follow the selected repository. Review comments, expanded states and commit drafts stay isolated per repository. Each task remembers its last chosen repository; if the list is truncated or timed out, Cindy keeps your selection and only falls back to the default when the directory is confirmed removed or no longer a repository. Switching is disabled while a Git write operation is running. SSH tasks, tasks on another computer and shared-task guests keep the existing single-repository view without a selector.

## Restore an archived task’s worktree

Open the archived task and select **Restore worktree** in the banner. If another task is still using the worktree, or Cindy cannot verify whether one is, recovery pauses and the saved draft stays in the snapshot. If the worktree folder changed after the snapshot was saved, Cindy leaves it as is rather than overwrite it, and the banner says so. You can retry from the same button later. After recovery, open the original worktree to continue editing the draft.

## Open a file with a plugin

On desktop, right-click a local file link in a message. Choose **Open with** followed by the plugin name. If several plugins support the extension, you can choose one each time. This leaves your default and click behavior unchanged.

Only enabled plugins with permission to open that file type appear. If the selected plugin can’t open it, choose another option from the menu. Files on another computer and cached attachments don’t offer plugin actions.

## Open a side chat with a buddy

After the first reply finishes in your main one-to-one chat with a buddy, use **+** in the right sidebar and select **New side chat**, select text in a reply and choose **Side chat**, or enter `/side`. Selected text becomes a quote, and text after `/side` becomes a draft question. The side chat uses earlier completed turns as context, and the main chat can keep running.

## Merge queued messages

In a local task on desktop, open a queued message’s menu and choose **Merge into previous message**. This option appears only when adjacent messages can be sent together. Replies to async questions stay queued separately, and consecutive merges do not cross them.

## Edit the latest queued message with Up Arrow

In a desktop task, press `↑` when the input box is completely empty (no text, chips, quotes or attachments) and you are not browsing history or editing another queued message. Cindy opens the latest editable queued message for editing with the caret at the end, matching **Edit** in the message menu. When no queued message is editable, `↑` browses input history as before. Pressing `↑` while editing a queued message leaves your edit in place.

## Collapse a long update

On desktop, once the assistant finishes a long update and continues with a tool or another reply, click **Collapse** above the update. Click **Show full message** to read it in place. Updates start expanded, and the final reply stays visible. If the task stops with the update as the only reply, Cindy shows it in full.

Cindy remembers collapsed updates when you switch tasks. Jumping to a message expands it. Restarting the app resets updates to their expanded state.

## Return to an earlier question

In a desktop task or a private conversation with a buddy, tick marks appear to the left of the messages when at least four questions are loaded and there is room in the margin. Hover over a tick to preview the turn, or click it to jump to the original message. To hide the ticks in both places, search Settings for **Show question navigation rail** and turn it off.

## See where you left off in an earlier task

When you reopen a desktop session that has been quiet for at least five minutes and has made real progress, a short **Where you left off** note appears above the input. It says what was done and what comes next, or what is waiting for your decision. An auxiliary model writes it automatically. The note is shown only on screen: it is never added to the conversation or sent to the Agent. A single simple question and answer doesn’t produce one.

Select **×** on the card to close it; the same recap won’t come back. To turn recaps off, search Settings for **Show progress recap** and turn it off. Recaps currently cover ordinary sessions that run on this computer.

## See where a message came from

In a task on desktop or mobile, select a message’s source label to open the task or group chat it came from. If the source location was saved, Cindy scrolls to the original conversation and highlights the corresponding message. Older messages without a saved location still open the source task or group chat.

When a group task step finishes, Cindy skips empty files and files larger than 100 MiB. The step result lists each skipped file and the reason. Other eligible files still upload.

## Move a task to another project

In the task menu (right-click the task in the sidebar, or **···** at the top of the task), open **Move session** and pick a project, or choose **Choose project folder**, **New project…** or **Move to Chat**. The task stays on the same computer and continues in its new place.

If a local folder appears in the desktop sidebar but is missing from the move list, open the folder group’s menu and choose **Add folder as project**. Select the folder and create the project to make it available in the move list. This works even when all the tasks in the group are individually pinned.

If the task is running, Cindy asks how to move it first. **Move when this turn ends** shows a pending-move chip in that conversation’s header where **Cancel move** (**×**) takes the request back, and moves the task automatically once the current turn is over. **Stop now and move it** stops the turn, then moves the task.

## Continue a task on another computer

In the task menu, open **Move session**, pick a computer under **Continue on another computer**, check the dialog and select **Move to <computer>**. The task moves there with its conversation and project files, and continues on that computer. The task on the original computer becomes read-only; a notice at the top says where it continues, and **Open on <computer>** takes you there.

- By default the task continues as soon as it arrives. To have it wait for your next message instead, clear **Continue automatically when it arrives** in the dialog; Cindy remembers your choice.
- If a moved Pi task reports that its model source is disconnected, open the task on the destination computer, choose a connected source in the model picker, and select **Retry**. The original continuation is still at the front of the queue.
- If the task is running, choose whether to move it when the current turn ends or to stop it now and move it. Sending a new message while it waits keeps the task where it is. If messages are still queued, the task moves once they’re all done.
- If another task is using the same folder, Cindy waits for it to finish and then moves the task. You can keep using the task while it waits.
- Pick an offline computer marked **Wakes up automatically** and Cindy wakes it first, then moves the task once it’s online. This needs another Cindy computer online on the same local network.
- If the banner says the move was interrupted after the turn ended or stopped, check the reason it shows. If files change while packing or the transfer drops, Cindy retries a few times on its own. If it still fails, select **Try again**. To cancel the move, select **Keep it here**. If you lost permission to control the other computer, the task stays here. Restore access before starting a new move.
- The model, reasoning effort and permission mode stay the same, and the other computer doesn’t need to have the same model. Without it, the task first keeps using the model from the original computer, which needs remote control turned on and has to stay on and online. Otherwise it switches to a model for the same engine on the other computer, then to another engine there. The divider in the conversation says so. If no model is available, the task still moves and waits for you to choose one.
- Automations and the goal attached to the task move with it and keep working on the new computer; on the original computer those automations are removed and the goal stops. Script automations and automations that run a command before starting, use a custom webhook, or send results to a configured Cindy group stay paused on the original computer. Teammate routines also stay there and skip the moved task when they run. The dialog lists what moves along and what stays.
- Messages other tasks send to the original task are forwarded to the task on the new computer, and the sender is told the new address. Messages to the original task from an IM conversation, an official bot or a Feishu / Lark card get a reply saying which computer the task moved to. Share links are closed when the task moves.
- When the project is a Git repository with a remote, only the code changes go: commits not yet pushed, staged and unstaged edits, new files, and the ignored files listed in `.worktreeinclude` (such as `.env`). If the other computer already has the same repository, the task gets a new worktree in it; otherwise the repository is cloned there first. Dependencies, build output and other files Git ignores stay behind, and the task reinstalls what it needs. If the other computer can’t get the repository (for example, it has no access), the whole project folder goes instead.
- Anything outside the project folder, running processes and servers, and the original computer’s sign-ins and settings stay behind.
- Both computers need remote control turned on and a version of Cindy that supports moving tasks. Tasks from a Feishu / Lark chat can’t move yet.
- If the destination computer declines the session, check its remote control permissions. If it’s low on space, free up space there. If the version is too old, update Cindy on both computers. Then try again.
- If a self-hosted relay blocks attachments, check the relay settings and use a connection that supports attachments. Cindy won’t switch routes automatically.
- If delivery is unconfirmed, the original session stays locked for now. While it’s open, Cindy checks the receipt on its own and continues once it’s clear. Select **Try again** to check right away.
- If the move is cancelled, you can keep working on the original computer. On your phone, a moved task’s input box says it now continues on another computer.

## Dictate a message

Focus the message field in a new or existing task. Press **Option+Space** on macOS or **Ctrl+Shift+Space** on Windows, Linux X11, or a phone or tablet with an external keyboard. Hold for at least 450 ms while speaking, then release any key in the combination to finish. To record hands-free, tap once to start and again to finish. Review the transcript in the message field before sending.

On desktop, you can choose a different shortcut in **Settings > Voice Input**. On Wayland, choose a shortcut there first and use it with a Cindy input field focused.

## What if a group message stays gray?

If a gray message in a desktop group chat says delivery hasn’t been confirmed yet, keep the message and avoid resending it. You can check the same group or topic on your phone to see whether the message has appeared. Its absence alone doesn’t mean delivery failed. If the message says an earlier message couldn’t be sent, check the earlier message for details.

If the earlier message says “Not sent,” select **Retry**, or select **Delete** if you no longer want to send it. If Cindy couldn’t save the message locally before sending it, Cindy automatically resumes sending in order once it can write to local storage again.

## Start a thread from a message

In a desktop chat with a buddy, hover over your message or your buddy’s reply and click **Start a thread**. If it already has replies, click **View thread** to continue the discussion. Start a thread on another message for a separate discussion.

To give a thread a clearer name, right-click it in the thread list and choose **Rename**. On your phone, touch and hold it and choose **Rename topic**. Both devices show the same name, and its messages and position stay the same.

Click a thread reply link in a message to open the thread at that reply. Send your next message in the thread panel to continue there. If you click a buddy or group reply link inside a buddy thread panel, the reply opens in a new window so you can keep your current chat open.

If your buddy hands work to another session, click the title after **Handed to**, or expand the reply and click **Open session**. The session opens in a new window and your thread stays in the sidebar. You can also press Tab to focus the title, then press Enter to open it.

## Handle decisions from the main chat

In a buddy’s main chat on desktop, you’ll see **N waiting for you** above the message box when one of its topics or tasks needs an answer or permission. If a task fails, the same place shows **N failed**. Open it to pick an answer, add a condition, or choose **Allow once** or **Don't allow**. When you need to see images or read something long, choose **View images to choose** or **Open topic** to handle it there.

If the computer running the task is offline, you can still open the original topic and see content that has already loaded. Reconnect that computer to Cindy before checking the result. If delivery is still unconfirmed, wait for Cindy to check or look for the latest status in the topic. Submit again only if the original request is still waiting for your decision.

## Change a buddy’s main computer

In your buddy’s settings on desktop, check or change **Main Computer**. If that computer is offline, open the buddy’s chat to read synced messages. Select **Continue on This Computer** to run the buddy here.

The buddy’s conversation history follows the buddy. Sidebar sessions stay on their respective computers, as do working directories, connections and local files. If the sidebar can’t read sessions from the previous computer, you can still see what’s already loaded. Reconnect to that computer to refresh its list. To see only sessions on this computer, select only **Local** under **Session scope**.

## Change the buddy list layout

In the desktop sidebar, click **Switch view style** next to the buddies heading and choose **Compact list**. Each row still shows the name, time, latest message, and status. If you see avatars when the section is collapsed, click **+N** to return to your last list layout. The default is **List**. This computer remembers the choice separately for each account.

## Pin a buddy

Right-click a buddy in the desktop sidebar and choose **Pin**. You can pin buddies on this computer or another connected computer. Your other devices show the same pin when they connect to the computer that runs the buddy. Unpin from any connected device to update the others.

## Review and undo buddy memory tidying changes

Open **Settings → Personalization → Memory** and expand **Recent runs** under **Memory & skill tidying**. When a run changed text files inside a buddy’s `.cindy/memory/` or `.agents/skills/` folders, choose **View changes (N)** to inspect file-by-file diffs grouped by buddy. To revert that run, select **Undo** and confirm with **Undo tidying**: edited files return to their prior content, deleted files are restored, and newly added files are removed.

Cindy keeps detailed change records for the **5 most recent** runs that modified files. Older runs remain in the list without diff or undo actions. Undo isn’t available, or skips specific files, in the following cases:

- Undo runs per buddy as a whole: before writing anything, Cindy verifies every changed file for that buddy. If any file was edited, deleted, or recreated after tidying, or hits a symbolic link, that buddy is skipped completely without modifying its files (so content moved between files is never lost), and the blocking files are listed. Other buddies in the same run are unaffected. Verified buddies are restored in order (deleted files first, then modified files, then added files removed); if a write fails or the account switches mid-way, already-restored files for that buddy are rolled back to their pre-undo state (without overwriting newer external edits or marking the run undone).
- If a buddy already had a task running when tidying started, had other activity during the run, or its running state or activity couldn’t be verified, you can still view its changes, but undo isn’t offered for that buddy.
- If any file for a buddy is larger than 128 KiB, exceeds the 1 MiB per-run recording limit, involves a binary, non-UTF-8, hidden file, or symbolic link, or if a snapshot hit the scan limit, you can still inspect the recorded changes (hidden files record metadata only without storing content and don’t block undo when unchanged; uncertain additions or deletions are omitted when truncated), but undo isn’t offered for that buddy as a whole.
- If pre-tidying content couldn’t be captured, tidying still runs and the entry shows **No change record available**.
- Each run can be undone only once, and tidying and undo can’t run at the same time.
- If a buddy was deleted, its project folder is missing or moved, or a path hits a symbolic link, undo stops or skips those files rather than writing elsewhere.
- When connected to an older Host that doesn’t support change records, view and undo buttons are hidden.

## Remove empty local projects

Open any local project’s settings in the sidebar and choose **Remove empty local projects**. Each entry shows **No sessions** or **Archived sessions only**. Active sessions hidden by filters still count.

Select projects and choose **Review selection**. Check the folder paths and choose **Remove project**. This clears each selected project’s alias, icon, pin and recent folder entry. Sessions and files are kept. If any projects remain listed after removal, check them for new active sessions and review their settings before trying again.

## Adjust Buddy main chat rotation

Open Settings → General → Collaboration → Buddy main chat rotation. Enter a current context token limit and save. Leave it blank to disable this condition. When the underlying session has no current reading, message count, size and age still apply. Rotation preserves the chat, history, schedules and bindings.

Choose Reset chat rotation to restore just these defaults. Checks run every 60 minutes. After 30 idle minutes, the chat qualifies at 800 messages, 8 MiB, or 30 days with at least 40 messages. At 2000 messages or 16 MiB the idle wait is waived.

## Export a session

Open a local session’s menu on desktop and choose **Export session…**. Keep **Session bundle** to save a `.cshare` package for another Cindy desktop, or switch to **Markdown text** to save your messages and AI replies as a `.md` file without tool logs, reasoning, or image files.
