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
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

Connect your providers in Settings and confirm at least one model is available on each connection.

1. Open smart routing in Settings, create a model group and give it a name you will recognize in a task.
2. Add candidate models or sources. Check the account, device and model for each member and choose the routing mode offered in the form.
3. Select the group in a new task and send a short message. To use a specific model, select that model directly in the task.

If every member is unavailable, check the connections, remaining allowance and whether the computers hosting them are online.

If a turn hits an account limit after an automatic switch to a plugin source, the notice names the source used for the failed turn. When Cindy cannot confirm the source, the notice still shows the reset time if known.
