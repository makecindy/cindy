---
title: "Connect a model"
description: "Send a first message using Cindy AI, a subscription, an API key or a local service."
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/new-chat/SessionModelQuota.tsx"
  - "apps/desktop/src/renderer/components/new-chat/ModelSelector.tsx"
  - "apps/desktop/src/renderer/components/new-chat/UnifiedModelPanel.tsx"
  - "apps/desktop/src/renderer/components/new-chat/ByokGroupQuota.tsx"
  - "apps/desktop/src/renderer/components/new-chat/useByokGroupQuota.ts"
  - "apps/desktop/src/renderer/components/settings/AddProviderWizard.tsx"
  - "apps/desktop/src/main/maker-host/pi-google-ai-ultra.desktop.ts"
  - "apps/desktop/src/main/maker-host/pi-host.ts"
  - "apps/desktop/src/main/maker-host/pi-native-catalog.ts"
  - "apps/desktop/src/main/maker-host/model-plane/localCatalogOverrides.ts"
  - "packages/maker-core/src/agents/pi/index.ts"
  - "apps/desktop/src/renderer/components/settings/ProviderConnectionDialog.tsx"
  - "packages/model-providers/src/providerPresetOAuth.ts"
  - "apps/desktop/src/main/local-model-runtime/localConnectDetect.ts"
  - "apps/desktop/src/renderer/components/settings/ProvidersSection.tsx"
  - "apps/desktop/src/renderer/components/settings/OwnRemoteProviders.tsx"
  - "apps/desktop/src/renderer/components/settings/ReadOnlyProviderModels.tsx"
  - "apps/desktop/src/renderer/components/settings/SubscriptionAccountsSection.tsx"
  - "apps/desktop/src/renderer/components/settings/subscriptionAccountErrors.ts"
  - "apps/desktop/src/renderer/components/settings/ExistingSubscriptionLogins.tsx"
  - "apps/desktop/src/main/subscription-accounts/"
  - "apps/desktop/src/main/maker-ipc/agent-input-coordinator.ts"
  - "apps/desktop/src/main/maker-ipc/makerSendTransaction.ts"
  - "apps/desktop/src/main/plugin-engine-accounts/runtime.ts"
  - "apps/desktop/src/main/plugin-engine-accounts/agent.ts"
  - "apps/desktop/src/renderer/i18n/locales/en/common.json"
  - "apps/desktop/src/renderer/i18n/locales/zh-CN/common.json"
  - "packages/maker-core/src/agents/codex/env-builder.ts"
  - "packages/maker-core/src/agents/codex/index.ts"
  - "apps/desktop/src/main/maker-host/auth-adapters.ts"
  - "apps/desktop/src/main/maker-host/codex-global-rules.ts"
  - "apps/desktop/src/renderer/components/settings/SettingsView.tsx"
  - "apps/desktop/src/renderer/components/settings/UserPromptSection.tsx"
  - "apps/desktop/src/renderer/components/settings/PersonalizationDetails.settings-search.ts"
  - "apps/desktop/src/renderer/components/settings/usage/YearRecapButton.tsx"
  - "apps/desktop/src/renderer/components/settings/usage/recapStory.ts"
  - "apps/desktop/src/renderer/assets/recapStoryArt.ts"
  - "apps/desktop/src/renderer/assets/recapCharts.ts"
  - "apps/desktop/src/main/usage/recapProviderYears.ts"
  - "packages/maker-shared/src/recapConnections.ts"
  - "packages/maker-shared/src/recapInvitation.ts"
  - "apps/mobile/src/recap/RecapTicket.tsx"
verified: 2026-12-31
verifiedRevision: 2bb40f5e5674cda18a1cfd6fa954832faaeeef2d
---

Open **Settings → Model Providers** and choose a source you have access to.

- **Cindy AI** — Sign in to Cindy and check the connection, available models and balance. On an organization account, availability depends on the services your organization enables.
- **Existing subscription** — Add a provider, choose your subscription service, then sign in through the browser or complete the device-code flow. Return to Cindy and select the models you want to use.
- **API key** — Search the provider list, enter your provider-issued key in the connection form, select the models your account can use and save.
- **Local or self-hosted service** — Start the service and load a model first. Choose the detected service or add a custom connection using the endpoint and model ID it actually serves.

Return to a new task, pick a model from this connection and send “Reply with OK.” If the connection is saved but the model is missing, check that the model is enabled and supported by the task's selected engine. [Troubleshoot model errors](/docs/en/troubleshooting/overview/)

To see the latest models from another computer signed in to your account, select its provider in **Settings → Model Providers**. In **Available Models**, click **Refresh Model List**. If the refresh fails, select **Retry** in the notification.

If you can’t get the model list when adding or refreshing a Google Vertex AI connection, check your API key and its permissions. A key that works for chat may lack permission to list models. You can enter a model ID manually when adding or editing the connection.

## Limit thinking on a self-hosted vLLM model

If the model exhausts its output allowance before returning an answer, first check that the service accepts `thinking_token_budget`. Services without support may reject the request. For custom Chat Completions models, Pi sends your budget even if the model lists no reasoning levels or you select **Unspecified**. Pi skips the budget for models explicitly marked as unable to reason.

Quit Cindy and open `model-catalog-overrides.json` in the current account's data directory. Under `patches`, find the `provider ID:model ID` entry and add `"thinkingTokenBudget": 8192` to `perAgent.pi`, keeping other settings intact. URL-encode the connection's internal provider ID and keep the model ID unchanged. A new file can look like this.

```json
{
  "version": 1,
  "patches": {
    "local-reasoner:qwen/test": {
      "perAgent": { "pi": { "thinkingTokenBudget": 8192 } }
    }
  }
}
```

Save and restart Cindy. All reasoning levels use the same positive integer limit. Pi reduces the budget to leave 1024 tokens for the answer and omits it when the output limit is 1024 or less. Remove `thinkingTokenBudget` and restart to restore defaults. Generic custom connections omit the budget by default, and the vLLM preset calculates it from the reasoning level.

## Check a companion’s remaining quota on desktop

Open the companion chat and look beside the model name in the composer. The percentage shows the available quota for the OpenAI or Claude subscription used by this chat. After you switch sources, the number appears once Cindy confirms the new account.

When several limits apply, the percentage usually reflects the weekly allowance. It drops to 0% if the shorter window runs out. Open the model picker to check the source. The percentage stays hidden when the account or its quota is unknown.

## Check your organization’s model group quotas on desktop

Sign in with your organization account and open the model selector in a new task. Click the balance or limit notice next to a model to see how much you’ve used, the limit, the remaining balance and the reset time when available.

You can check limits for Cindy AI and organization-provided models (BYOK), including models available only through a plugin. You won’t see a group quota if the model requires approval, an unlimited group grants access, or you use a personal API key.

When both limits apply, the list shows the smaller remaining balance and its period. Click the badge to see both. If both limits are exhausted, the badge shows the one that resets later. You can use the model again when both periods have a balance.

## Why don’t I see a year in review card?

From December 15 through January 7, Cindy shows an invitation on the desktop new task page and mobile home screen if you had token usage on at least seven days in the year being reviewed. The days can be spread out. Using multiple computers on the same day counts once.

You can still open your year in review from **Settings → Usage history** after just one day of usage or after opening or dismissing the invitation.

## Why does my year in review show fewer subscriptions than expected?

Open **Settings → Usage history**, select a computer or **All devices**, then open the year in review and go to **My setup**.

- **Providers used this year** counts providers that Cindy can identify in the retained usage records for the selected year. Cindy does not infer providers from model names.
- **Currently connected** uses the connections Cindy can read when you open the recap. The same subscription on several computers counts once. Distinct accounts with one provider count separately. This includes xAI and Google Gemini accounts connected through Antigravity. API keys do not count as subscriptions.

If you see **Partial data**, bring your computers online, check that Cindy can reach them, then reopen the recap. Older versions and earlier records may lack provider information. Recap images and videos show counts without account identities.

## How can I see how each model’s usage has grown?

In your year in review, drag along the chart in **Daily top 3** or **Top 3 · Last 7 days** to see the rankings for a date. Each point shows the model’s token count for that day or the seven-day period ending on that date. All models share a fixed scale starting at zero. Open **Details** to see exact counts and each model’s share for the period.

For example, if a model’s usage grows from 4 million to 8 million tokens, its line doubles in height even if its share falls from 80% to 40%.

## Antigravity account temporarily unavailable after a disconnection

On the computer running the task, open **Settings → Model Providers → Antigravity**. If you see **Retry** next to the account, select it to check the sign-in status again. If the check timed out or the email address was unavailable, check the network first. You can stay signed in to Google.

If the task is already waiting for the network to return, Cindy rechecks any unconfirmed account identity during recovery. The task can continue once Cindy confirms the original account. If the task stopped, return to it and select **Retry**. If you see a different email address, check the account assigned to the task before deciding whether to switch.

## How do I send a queued message after Codex disconnects?

If the account service is only temporarily unreachable, a message in an existing task that is already waiting to retry stays on its original source and is sent automatically once the connection returns. It does not switch to another source on its own.

If Cindy cannot verify the original Codex subscription account, your message stays in the queue. To keep using that account, open **Settings → Model Providers → OpenAI** on the computer running the task. Check that the original account is signed in, then return to the task and select **Retry**.

To continue with a different source, choose another provider, computer supplying the model, or engine in the same task and select **Retry**. Once the switch takes effect, Cindy uses the new source for your queued message. Changing only the model or reasoning effort still requires the original account. You don’t need to send the same message again.

## Troubleshoot a local OpenAI subscription connection

- **Codex component unavailable**: Restart Cindy, then try again in **Settings → Model Providers → OpenAI**.
- **ChatGPT sign-in could not be verified**: Check that Codex is signed in with the intended ChatGPT account. An API key alone does not confirm a ChatGPT sign-in. This message does not mean your subscription has expired.
- **Codex is using an API key**: Sign in to Codex with ChatGPT, or choose **Sign in to another account** to use a separate configuration.
- **Codex configuration or account request error**: Check the Codex configuration and your ChatGPT sign-in, then try again. If the Codex process exited, restart Cindy and retry.
- **Account service unreachable**: Check your network connection and try again.

## Reuse an existing Codex login

If Codex is already signed in on this computer, open **Settings → Model Providers**, select **OpenAI** in the provider list, then open **More ways to add an account** beside the subscription account add button and choose **Connect an existing login…**. Review the account and directory before connecting. If you want a different configuration directory, first select **Choose another folder…** and review the resulting account and directory. Select **Connect** only for the intended account; connecting closes the dialog.

This shares the selected account's configuration with your CLI; it does not just copy credentials once. On execution paths without a separate history directory, tasks created by Cindy may write to the same Codex history directory and appear in native Codex Recents. A task's working directory and its history storage directory are different: a remote workspace or a different project directory does not guarantee isolated history.

If a task appears in native Codex Recents:

1. Check how the subscription account was connected: an explicitly linked login and an account retained after an upgrade are different cases. If you cannot recall, say so rather than inferring the connection method from the account name.
2. Use a new task without sensitive content to check for new history writes. If that task appears in native Codex Recents, it confirms a new shared-history write. Its absence does not prove isolation: with multiple subscription accounts, Cindy may assign the task to another account according to the pool strategy. Connecting a login adds it to the pool; it does not force new tasks to use that account.
3. If you want to reuse the login with isolated history, state that requirement in your feedback. Do not manually delete or move Codex state databases, session files or the entire configuration directory to clear Recents: that can affect native tasks and resuming older sessions.

Include the Cindy version, connection history and whether a new task appears. Credentials, full directory paths and conversation content are not needed.

## Why did my personal Codex instructions change after switching OpenAI accounts?

A local Codex task can use both project instructions and personal instructions from the account directory. After switching accounts, check personal instructions separately even if the project's `AGENTS.md` still applies.

- **Separate subscription accounts created by Cindy** each have their own configuration directory, such as `~/.codex-cindy-…`. These directories do not automatically sync `~/.codex/AGENTS.md`. For instructions specific to one account, confirm which directory that account uses and maintain its `AGENTS.md` there.
- **When you connect an existing login**, personal instructions come from the Codex directory you selected. If Cindy uses a separate history directory, it prepares copies of the instructions from the selected directory and preserves existing user-managed files. Edit the source files in the selected directory.

To use the same preference across accounts in Cindy, open **Settings → Personalization**, find **Custom Prompts**, enter the preference and select **Save**. This setting also applies to Claude sessions in Cindy. Start a new local Codex task to check the result. For example, set “Start each answer with a one-sentence summary” and then ask a regular question.

If the result is unexpected, check which account the task used and whether its directory also contains `AGENTS.override.md`. When reporting the issue, share how you connected the account and which files exist. Omit full paths, instruction text and credentials.

## Use Google AI Ultra with Pi

In **Settings → Model Providers**, select **Add provider**, then **Google AI Ultra (Pi)**. If Cindy detects an existing Ultra login in your local Pi configuration, choose **Use local Pi sign-in**. Otherwise, choose **Sign in** and finish Google authorization in your browser. In a new Pi task, pick one of the Ultra models.

Google AI Ultra uses a local Pi sign-in. If a task on another computer or over SSH says it can't use this provider, choose another provider or start a local Pi task on the computer where you signed in.

Cindy reads the Ultra login from the Pi directory specified by `PI_CODING_AGENT_DIR`, or from `~/.pi/agent` by default. It stores a separate copy for the current Cindy profile. Cindy's Pi runtime refreshes that copy independently. If the authorization expires or you switch accounts in the CLI, open the connection again and import the intended login.
