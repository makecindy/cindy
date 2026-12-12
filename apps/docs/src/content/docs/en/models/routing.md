---
title: "Choose models through a group"
description: "Set up smart routing across model connections you already use."
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/components/settings/ModelGroupsSection.tsx"
  - "apps/desktop/src/renderer/components/new-chat/UnifiedModelPanel.tsx"
  - "apps/desktop/src/main/model-groups/pick.ts"
  - "apps/desktop/src/main/model-groups/recoveryPick.ts"
verified: 2026-12-12
verifiedRevision: 620b64091ea97da18c735c40570cb16ff18c7522
---

Connect your providers in Settings and confirm at least one model is available on each connection.

1. Open smart routing in Settings, create a model group and give it a name you will recognize in a task.
2. Add candidate models or sources. Check the account, device and model for each member and choose the routing mode offered in the form.
3. Select the group in a new task and send a short message. To use a specific model, select that model directly in the task.

If every member is unavailable, check the connections, remaining allowance and whether the computers hosting them are online.

## Keep backup sources in reserve

Choose **Auto** and set each source to **Primary**, **Backup** or **Fallback**. New sources start as Primary. If any primary source can handle the request, it stays in use even when its quota is low. Backup sources take over only when no primary source is available. Fallback sources are last.

Within a tier, routing considers remaining quota, concurrent sessions and recent performance. Messages with images favor available sources that can read them. Automatic switches also take the length of the existing conversation into account.

To use a subscription before a metered connection, set the subscription to **Primary** and the metered connection to **Fallback**.
