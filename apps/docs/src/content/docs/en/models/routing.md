---
title: "Choose models through a group"
description: "Set up smart routing across model connections you already use."
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/components/settings/ModelGroupsSection.tsx"
  - "apps/desktop/src/renderer/components/settings/ModelGroupRouteExceptions.tsx"
  - "apps/desktop/src/shared/modelGroupRouteFor.ts"
  - "apps/desktop/src/shared/modelGroups.ts"
  - "apps/desktop/src/main/model-groups/turnRouting.ts"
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
  - "apps/desktop/src/main/quota-overview/widgetSnapshot.ts"
  - "apps/mobile/app/usage.tsx"
  - "apps/mobile/src/widgets/UsageDashboard.tsx"
  - "apps/mobile/src/widgets/usageWidgetSync.ts"
verified: 2026-12-18
verifiedRevision: 6a2a51f2eceb5716561431759e8922a69b1bc391
---

Connect your providers in Settings and confirm at least one model is available on each connection.

1. Open smart routing in Settings, create a model group and give it a name you will recognize in a task.
2. Add candidate models or sources. Check the account, device and model for each member and choose the routing mode offered in the form.
3. Select the group in a new task and send a short message. To use a specific model, select that model directly in the task.

If the desktop app cannot confirm smart routing, open the session and check the current model and group. If your message already appears in the conversation, you do not need to resend it. If detaching fails, the picker keeps the original group visible. Check that the computer is online and try again.

If every member is unavailable, check the connections, remaining allowance and whether the computers hosting them are online.

## Choose a model by time of day

Suppose your provider offers off-peak pricing for model B from 23:00 until 08:00 the next day.

1. In **Settings → Providers → Smart routing**, use **New route** to create two smart model routes. Put only model A in “Everyday” and only model B in “Off-peak”.
2. Open “Everyday”. Under **Exceptions → Add an exception**, choose **A time of day**. Set the hours to 23:00 and 08:00, select “Off-peak” under **Use instead**, and click **Add**.
3. Choose “Everyday” when starting a new task. New tasks use model B from 23:00 and switch back to model A at 08:00.

The time zone is local to the computer that runs the routing rules. Leave the days blank for every day. If you select only Friday, the early hours of Saturday count as part of Friday night.

An ongoing task may keep its current model to reuse cached context. If **Switch sources automatically when one fails** is off, a task may also keep using model B after off-peak hours end. To apply the current time slot immediately, start a new task and choose “Everyday”.

## Keep backup sources in reserve

Choose **Auto** and set each source to **Primary**, **Backup** or **Fallback**. New sources start as Primary. If any primary source can handle the request, it stays in use even when its quota is low. Backup sources take over only when no primary source is available. Fallback sources are last.

Within a tier, routing considers remaining quota, concurrent sessions and recent performance. Messages with images favor available sources that can read them. Automatic switches also take the length of the existing conversation into account.

To use a subscription before a metered connection, set the subscription to **Primary** and the metered connection to **Fallback**.

If a turn hits an account limit after an automatic switch to a plugin source, the notice names the source used for the failed turn. When Cindy cannot confirm the source, the notice still shows the reset time if known.

## Check a model group's remaining quota on your phone

Open the sidebar and tap **Usage overview**. Cindy automatically selects one computer. If the **Smart routing** tab appears, tap it to see each group's remaining quota. Tap a group with an arrow to explore its models and accounts. A label such as **×6** means the reading combines six accounts.

If you have multiple computers, tap the computer name at the top to switch computers, view **All computers**, or return to **Automatic**. This choice leaves your widget's automatic selection unchanged. **All devices** on the token chart describes the usage data the selected computer reports.

Widgets normally follow the quota tab selected in the computer's menu bar or system tray. If you pin or hide accounts in a widget, it shows individual accounts.
