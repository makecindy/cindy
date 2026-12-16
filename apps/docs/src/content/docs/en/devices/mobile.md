---
title: "Connect your phone to your computer"
description: "Scan to sign in, find the computer on your phone and continue a task."
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/sidebar/MobileDownloadDialog.tsx"
  - "apps/desktop/src/renderer/components/sidebar/useQrLoginHandoff.ts"
  - "apps/desktop/src/renderer/components/settings/RemoteControlSection.tsx"
  - "apps/desktop/src/renderer/components/settings/UserProfileCard.tsx"
  - "apps/mobile/app/(auth)/login.tsx"
  - "apps/mobile/app/qr-scan.tsx"
  - "apps/mobile/app/settings/appearance.tsx"
  - "apps/mobile/src/session/ChatSnow.tsx"
  - "apps/mobile/app/sessions/new.tsx"
  - "apps/mobile/app/sessions/[sessionId].tsx"
  - "apps/mobile/src/session/BotGroupChatScreen.tsx"
  - "apps/mobile/src/auth/**"
  - "apps/mobile/src/device-link/DeviceIconEditorSheet.tsx"
  - "apps/mobile/src/session/HomeSurface.tsx"
  - "apps/mobile/src/session/ComposerPrButton.tsx"
  - "apps/mobile/src/session/PromptRecommendation.tsx"
  - "apps/mobile/src/session/usePromptRecommendationVisibility.ts"
  - "apps/mobile/plugins/watch-voice/**"
  - "apps/mobile/src/watch-voice/**"
  - "apps/mobile/plugins/with-carplay.js"
  - "apps/mobile/modules/cindy-carplay/**"
  - "apps/mobile/src/carplay/**"
  - "apps/mobile/src/voice-call/MobileVoiceCallHost.tsx"
verified: 2026-12-16
verifiedRevision: a190c9e8008363ca26236010e6a0506337e42e11
---

1. Sign in on the computer. Open **Settings** → **General** and click the QR code icon **My QR code** on the right of your account card to open **Control Cindy Remotely**.
2. Install the same Cindy edition on the phone. When the desktop invites you to scan with the Cindy app, tap **Scan to sign in** below **Continue** on the phone's sign-in screen, scan the code, then check the device name on the computer and click **Allow**. Click **Refresh** if the code expires. If the QR code opens a download page instead, install the app and sign in with the same account.
3. Look for **Allow same-account devices to control this machine** in the desktop dialog. If it shows **Enable**, open it and turn on the permission.
4. Keep Cindy running and the computer online. On the phone, select the computer in the devices list, open an existing task and send a message. The same message should appear in the desktop task.

If the computer is missing, check the account and edition on both devices and make sure the computer is awake. To see or operate the screen, [enable remote desktop](/docs/en/devices/remote-desktop/).

Tap the device name above the task list to change which tasks you see. A checkmark marks the current device. Other devices show their icons. To change one, open **Manage devices** at the bottom of the menu, select the computer, then tap **Edit icon**. Choose a preset or a photo, or restore automatic detection. The choice is saved for the current account on this phone.

## Continue a conversation on iPhone

If you see ↘ above the message field after a reply, tap the text beside it to fill in the full suggestion. Long suggestions preview on one line. Edit the text as needed, then tap Send when you’re ready.

The suggestion stays hidden while you have a draft. Clear the draft and dismiss the keyboard to see it again. Swipe left or right on the suggestion to dismiss it for this reply, even if you reopen the keyboard.

If the task has linked pull requests (PRs), tap the rings above the message field to see the list. Tap a PR for details. A red cross inside a ring means a check failed.

## December snow on iPhone and iPad

Snow appears by default each December, based on the local date on your device. It falls across new sessions, direct chats, and group chats. Snow rests on the message field and the separate + button. With iOS Reduce Motion enabled, only the drifts appear. Both effects stop outside December.

Turn off **Snow in chats** in **Settings** → **Appearance** to keep snow off on this device, even after a restart or next December. Turning the switch back on enables snow only during December.

## Start a task on Apple Watch

If your iPhone build includes the watch app, sign in on iPhone and connect a computer first. Open Cindy on the paired watch and tap **New Task**. Dictate a request or choose a phrase. Check the text and destination computer before tapping **Send**. You can also add the task shortcut in Shortcuts and assign it to the Action button on supported models.

- Tap a task under **Needs You**, **Running**, or **Done** for a short conclusion. Tap **Open on iPhone** for the full reply. If the task doesn’t open automatically, use the Cindy Handoff banner in the iPhone app switcher.
- Dictate a reply or tap **Continue** or **Try another approach**. **Stop** requests that the computer stop the current task. Check the confirmation before assuming the action succeeded.
- Review the request in the notification. You can pick an ordinary single choice or tap **Allow Once** for a low-risk read. For email, payments, deletion, or any request marked for iPhone review, open the task on iPhone to check the full details first.
- Use **Computers** to check connections or switch devices. **Wake** appears only when a wake route is available. Offline results may be cached. Check your network and open Cindy on the paired iPhone to sync again.
- Connect headphones to hear the result from the task detail view. In **Morning Briefing**, tap **Add Health Data** and choose what to share. Task counts still work without health access. Sleep, resting heart rate, and steps stay on your watch.

## Continue a voice conversation in CarPlay

You need iOS 26.4 or later, a compatible car, and a version of Cindy with CarPlay enabled. Before driving, sign in on your iPhone, connect to your computer, allow microphone access, and try a voice call with a buddy.

- Open Cindy in CarPlay and tap the voice button. You can keep talking and hear the replies. To switch buddies, end the call and tap **Buddies**.
- In **Recents**, choose a task or conversation. If you see **Continue talking**, tap it to resume the conversation on the original computer. Some tasks only support playback. Once the task finishes, tap **Hear result** to hear a short reply without opening the microphone.
- CarPlay shows no transcript and offers no approval controls. Park safely before reviewing requests to send email, make payments, or delete items on your iPhone. Keep in mind that passengers can hear spoken replies.
- Leaving Cindy on the car display or disconnecting CarPlay stops playback and calls started from that display. Tap to start again when you return.
