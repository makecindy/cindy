---
title: "Connect a model"
description: "Send a first message using Cindy AI, a subscription, an API key or a local service."
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/settings/AddProviderWizard.tsx"
  - "apps/desktop/src/renderer/components/settings/ProviderConnectionDialog.tsx"
  - "packages/model-providers/src/providerPresetOAuth.ts"
  - "apps/desktop/src/main/local-model-runtime/localConnectDetect.ts"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

Open **Settings → Model Providers** and choose a source you have access to.

- **Cindy AI** — Sign in to Cindy and check the connection, available models and balance. On an organization account, availability depends on the services your organization enables.
- **Existing subscription** — Add a provider, choose your subscription service, then sign in through the browser or complete the device-code flow. Return to Cindy and select the models you want to use.
- **API key** — Search the provider list, enter your provider-issued key in the connection form, select the models your account can use and save.
- **Local or self-hosted service** — Start the service and load a model first. Choose the detected service or add a custom connection using the endpoint and model ID it actually serves.

Return to a new task, pick a model from this connection and send “Reply with OK.” If the connection is saved but the model is missing, check that the model is enabled and supported by the task's selected engine. [Troubleshoot model errors](/docs/en/troubleshooting/overview/)
