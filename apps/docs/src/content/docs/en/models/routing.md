---
title: "Choose models through a group"
description: "Set up smart routing across model connections you already use."
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/components/settings/ModelGroupsSection.tsx"
  - "apps/desktop/src/renderer/components/new-chat/UnifiedModelPanel.tsx"
  - "apps/desktop/src/renderer/components/chat/ErrorBanner.tsx"
  - "apps/desktop/src/renderer/components/chat/ErrorMessageCard.tsx"
  - "apps/desktop/src/renderer/components/chat/InterruptedTurnBanner.tsx"
  - "apps/desktop/src/renderer/lib/makerChatStore.ts"
  - "apps/desktop/src/main/messagePersistBroadcaster.ts"
  - "packages/maker-core/src/agents/acp/session.ts"
  - "apps/desktop/src/main/model-groups/pick.ts"
  - "apps/desktop/src/main/model-groups/recoveryPick.ts"
  - "apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/CCAgentSessionView.tsx"
verified: 2026-12-13
verifiedRevision: 98610377c3cb85ab938b4eac004d29e155f1ce96
---

Connect your providers in Settings and confirm at least one model is available on each connection.

1. Open smart routing in Settings, create a model group and give it a name you will recognize in a task.
2. Add candidate models or sources. Check the account, device and model for each member and choose the routing mode offered in the form.
3. Select the group in a new task and send a short message. To use a specific model, select that model directly in the task.

If the desktop app cannot confirm smart routing, open the session and check the current model and group. If your message already appears in the conversation, you do not need to resend it. If detaching fails, the picker keeps the original group visible. Check that the computer is online and try again.

If every member is unavailable, check the connections, remaining allowance and whether the computers hosting them are online.

## Keep backup sources in reserve

Choose **Auto** and set each source to **Primary**, **Backup** or **Fallback**. New sources start as Primary. If any primary source can handle the request, it stays in use even when its quota is low. Backup sources take over only when no primary source is available. Fallback sources are last.

Within a tier, routing considers remaining quota, concurrent sessions and recent performance. Messages with images favor available sources that can read them. Automatic switches also take the length of the existing conversation into account.

To use a subscription before a metered connection, set the subscription to **Primary** and the metered connection to **Fallback**.

If a turn hits an account limit after an automatic switch to a plugin source, the notice names the source used for the failed turn. When Cindy cannot confirm the source, the notice still shows the reset time if known.
