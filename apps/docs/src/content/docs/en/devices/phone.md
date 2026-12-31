---
title: "Run a session on your phone"
description: "Use Pi on your phone or accept a request from a computer signed in to the same account."
sidebar:
  order: 2
sources:
  - "apps/mobile/app/phone.tsx"
  - "apps/mobile/src/session/HomeSurface.tsx"
  - "apps/mobile/src/local-host/**"
  - "apps/mobile/modules/cindy-phone-tools/**"
  - "apps/desktop/src/main/maker-ipc/phoneTaskMailbox.ts"
  - "apps/host/src/device-link.ts"
  - "packages/lizi-mcps/src/xdt-helper/host_services.ts"
verified: 2026-12-31
verifiedRevision: 86a9dfbdf3bbbe3a8d69c62d1da2e29cd83d0438
---

## Start without a computer

1. Sign in to Cindy on your phone and tap **On this phone** on the home screen.
2. Enter the **Model ID**. For Cindy AI, choose an ID available to your account and leave the URL and key blank. For your own provider, enter an HTTPS base URL compatible with OpenAI Chat Completions and your API key. The model must support streaming and tool calls.
3. Tap **Save** and ask Cindy to check the time on your phone. Tap the plus sign to start a new chat. Tap the history icon to review or delete chats.

Pi runs the steps and tools on your phone. You still need a network connection to the model. The model receives messages and any content you let Cindy read. Your phone keeps the key in secure storage. It keeps up to 128 chats per account with activity in the last 30 days. Older entries may be removed sooner to limit storage use.

## Choose what Cindy can do

- To send a text file or photo to the model, approve the request and pick the item. Photo analysis requires a model that supports images.
- You choose where to share text in the system share sheet. On Android you can also review and save a calendar draft.
- Some Android builds include **Control other apps**. Tap the model name, choose that option and enable the accessibility service in Android settings. Each action requires your approval, including opening an app, reading visible text, tapping, typing and scrolling. Check the app and action each time. Cancel and take over for passwords, verification codes or payments. You can disable the service in Android accessibility settings at any time.

## Accept a request from a computer

1. [Connect your phone to the computer](/docs/en/devices/mobile/) using the same account. Both apps need to support this feature. Under **On this phone**, tap the inbox icon, select the online computer and keep the inbox open.
2. In a chat on that computer, ask Cindy to send your phone a request to check the time. Specify which phone if you have several. On your phone, tap **Continue** and check the request and the destination computer. Work begins after you approve. The computer can withdraw a request before you accept it.
3. Your phone sends the answer back. Ask for the result in the original chat on the computer. Follow-up messages you type on the phone stay in that chat on your phone.

If you see **Waiting to return the result**, tap **Send again**, or select the same computer in the inbox. Only the result or failure status is resent. If the app closed during a run, check what happened before repeating any actions. Requests expire on the computer after seven days.
