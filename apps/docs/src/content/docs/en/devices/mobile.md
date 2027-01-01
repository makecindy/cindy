---
title: "Connect your phone to your computer"
description: "Scan to sign in, find the computer on your phone and continue a task."
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/settings/RelayServicePanel.tsx"
  - "apps/desktop/src/main/device-link/selfHostedRelayRuntime.ts"
  - "apps/harmony/entry/src/main/ets/pages/SettingsPage.ets"
  - "apps/harmony/entry/src/main/ets/pages/TaskContent.ets"
  - "apps/harmony/entry/src/main/ets/services/homeManagement.js"
  - "apps/harmony/entry/src/main/ets/services/nativeEntry.js"
  - "apps/harmony/entry/src/main/ets/services/workspace.js"
  - "apps/desktop/src/renderer/components/sidebar/MobileDownloadDialog.tsx"
  - "apps/desktop/src/renderer/components/sidebar/useQrLoginHandoff.ts"
  - "apps/desktop/src/renderer/components/settings/RemoteControlSection.tsx"
  - "apps/desktop/src/renderer/components/settings/UserProfileCard.tsx"
  - "apps/desktop/src/main/remote-desktop/windowsEditable.ts"
  - "apps/desktop/native/remote-desktop/windows-input/src/editable.rs"
  - "apps/mobile/app/(auth)/login.tsx"
  - "apps/mobile/app/qr-scan.tsx"
  - "apps/mobile/app/sessions/[sessionId].tsx"
  - "apps/mobile/src/auth/**"
  - "apps/mobile/src/device-link/DeviceIconEditorSheet.tsx"
  - "apps/mobile/src/remote-terminal/**"
  - "apps/mobile/src/remote-desktop/RemoteDesktopScreen.tsx"
  - "apps/mobile/src/remote-desktop/RemoteDesktopChrome.tsx"
  - "apps/mobile/src/remote-desktop/RemoteDesktopChrome.ios.tsx"
  - "apps/mobile/src/session/agentErrorI18n.ts"
  - "apps/mobile/src/session/HomeSurface.tsx"
  - "apps/mobile/src/session/BotGroupMessageAttachments.tsx"
  - "apps/mobile/src/session/BotGroupChatScreen.tsx"
  - "apps/mobile/src/session/BotGroupComposer.tsx"
  - "apps/mobile/src/session/PendingSendBubble.tsx"
  - "apps/mobile/src/session/OutboxUploadStatus.tsx"
  - "apps/mobile/src/session/outboxUploadProgress.ts"
  - "apps/mobile/src/session/confirmCancelUpload.ts"
  - "apps/mobile/src/chat/chatServerUpload.ts"
  - "apps/mobile/src/session/DeliveredFiles.tsx"
  - "apps/mobile/src/session/ShareSelectionBar.tsx"
  - "apps/mobile/src/session/conversationShareMarkdown.ts"
  - "apps/mobile/src/session/conversationShareMarkdownFile.ts"
  - "apps/mobile/src/session/shareDeliveredFiles.ts"
  - "apps/mobile/src/session/RemoteAttachmentPreview.tsx"
  - "apps/mobile/src/session/ImageLightbox.tsx"
  - "apps/mobile/src/session/PreviewChrome.tsx"
  - "apps/mobile/src/session/InlineVideoPlayer.tsx"
  - "apps/mobile/src/session/VideoDownloadButton.tsx"
  - "apps/mobile/src/device-link/peerVideoQuality.ts"
  - "apps/desktop/src/main/device-link/mobileVideoPreview.ts"
  - "apps/mobile/src/device-link/videoRangeCache.ts"
  - "apps/mobile/src/plugins/PluginWebPreview.tsx"
  - "apps/mobile/src/plugins/pluginLocalPreview.ts"
  - "apps/mobile/src/plugins/tapTapPlayPreview.ts"
  - "apps/mobile/src/session/ComposerAttachmentTray.tsx"
  - "apps/mobile/src/session/mobileLocalAttachmentUpload.ts"
  - "apps/mobile/src/session/useMobileLocalAttachments.ts"
  - "apps/mobile/src/session/ComposerPrButton.tsx"
  - "apps/mobile/src/session/PromptRecommendation.tsx"
  - "apps/mobile/src/session/usePromptRecommendationVisibility.ts"
  - "apps/mobile/plugins/with-carplay.js"
  - "apps/mobile/modules/cindy-carplay/**"
  - "apps/mobile/src/carplay/**"
  - "apps/mobile/src/voice-call/MobileVoiceCallHost.tsx"
  - "apps/mobile/plugins/watch-voice/**"
  - "apps/mobile/src/watch-voice/**"
verified: 2026-12-28
verifiedRevision: f07d532fa5db625f0e476bc412c5e27f5007cd75
---

1. Sign in on the computer. Open **Settings** → **General** and click the QR code icon **My QR code** on the right of your account card to open **Control Cindy Remotely**.
2. Install the same Cindy edition on the phone. When the desktop invites you to scan with the Cindy app, tap **Scan to sign in** below **Continue** on the phone's sign-in screen, scan the code, then check the device name on the computer and click **Allow**. If the phone is already signed in, scanning with the system camera or opening the sign-in link asks before switching accounts. Click **Refresh** if the code expires. If the QR code opens a download page instead, install the app and sign in with the same account.
3. Look for **Allow same-account devices to control this machine** in the desktop dialog. If it shows **Enable**, open it and turn on the permission.
4. Keep Cindy running and the computer online. On the phone, select the computer in the devices list, open an existing task and send a message. The same message should appear in the desktop task.

If the computer is missing, check the account and edition on both devices and make sure the computer is awake. To see or operate the screen, [enable remote desktop](/docs/en/devices/remote-desktop/).

When controlling a Windows computer from your phone, tap a text field. If Cindy detects that you can edit it, the keyboard panel opens automatically. For password fields, or if the keyboard stays closed, check that the caret is in the right place and tap the keyboard icon on the remote desktop toolbar.

Tap the device name above the task list to change which tasks you see. A checkmark marks the current device. Other devices show their icons. To change one, open **Manage devices** at the bottom of the menu, select the computer, then tap **Edit icon**. Choose a preset or a photo, or restore automatic detection. The choice is saved for the current account on this phone.

## Paste multiple lines in a remote terminal

Tap **Paste** in the shortcut bar on your phone. If the terminal has bracketed paste enabled, the text appears on the input line for you to review. Otherwise, your phone shows a preview. Tap **Cancel** to keep your draft or **Send** to send the text. Commands may run immediately when you send them.

## What to do if Codex stops after repeated context compaction

Tap **Error Details** to see the input size Codex reported. That number can’t tell you whether an external action went through. Before continuing, check the original session’s queued messages and the last step with a confirmed result. For orders or payments, check the service’s records first. Don’t resubmit while the status is unclear.

## Continue a voice conversation in CarPlay

You need iOS 26.4 or later, a compatible car, and a version of Cindy with CarPlay enabled. Before driving, sign in on your iPhone, connect to your computer, allow microphone access, and try a voice call with a buddy.

- Open Cindy in CarPlay and tap the voice button. You can keep talking and hear the replies. To switch buddies, end the call and tap **Buddies**.
- In **Recents**, choose a task or conversation. If you see **Continue talking**, tap it to resume the conversation on the original computer. Some tasks only support playback. Once the task finishes, tap **Hear result** to hear a short reply without opening the microphone.
- CarPlay shows no transcript and offers no approval controls. Park safely before reviewing requests to send email, make payments, or delete items on your iPhone. Keep in mind that passengers can hear spoken replies.
- Leaving Cindy on the car display or disconnecting CarPlay stops playback and calls started from that display. Tap to start again when you return.

## Continue a conversation on iPhone

If you see ↘ above the message field after a reply, tap the text beside it to fill in the full suggestion. Long suggestions preview on one line. Edit the text as needed, then tap Send when you’re ready.

The suggestion stays hidden while you have a draft. Clear the draft and dismiss the keyboard to see it again. Swipe left or right on the suggestion to dismiss it for this reply, even if you reopen the keyboard.

If the task has linked pull requests (PRs), tap the rings above the message field to see the list. Tap a PR for details. A red cross inside a ring means a check failed.

## Get task and chat notifications on HarmonyOS

:::cn
In a China edition build with Huawei Push Kit support, open **Settings → Notifications → Task and chat notifications** and allow notifications on your phone. The text below the switch shows which notifications are available. If only one type is available, open Cindy to check the others. Turn off **Show chat previews** to hide message content.

Tap a task notification to open the task. Review any approval request in Cindy before you respond. Tap a chat notification to open the group, thread, or companion conversation. If Cindy reports an account mismatch, switch to the account that received the notification. If system notifications are off, tap **System notification settings**, allow notifications, then turn them on in Cindy.
:::

## Play a game from your computer on your phone

Keep your computer online. On your phone, open the task and tap **Play on phone** on the TapTap Play preview card. An immersive preview shows the game title and cover, if available, while it loads. On a slow connection the download keeps going, with the downloaded size and speed shown below the title. If the connection drops, the download continues once it is back.

Games with a demo start playing automatically. Tap the game or **Play** to take over, then tap **For You** at the top to watch the demo again. For games without a demo, tap **Play** on the cover.

To send a message without losing your place, tap the down arrow at the top right. The game pauses and **Keep playing** appears above the message box. Tap it to return to the same moment, or tap **×** beside it to end the session. Multiplayer rooms keep running while minimized. If you leave the task, stay in another app too long, or your phone reclaims the game page, the game starts over next time.

Tap **×** at the top left to return to the Cindy card. After changing the code on your computer, tap the game title during the demo to open the details, then tap **Reload webpage**.

The preview only shows your current game. Likes and follows stay local. If the TapTap Play interface is unavailable, the game opens directly with **×** at the top left and reload at the top right.

## Add a large video to a task

On your Android phone or iPhone, open a task that runs on your computer. Tap **+** next to the message box, choose **File**, then select the video. You can keep typing while the file is being prepared. If the card shows a percentage during preparation, it tells you how much of the file has been checked. Upload progress is shown separately when available.

After 30 seconds without a progress update, the card suggests waiting. You can also tap **×** when available to cancel that attachment and keep your draft. The notice disappears when progress resumes.

## Cancel a message while its attachment uploads

After you send a single attachment, the message shows how much has uploaded and the total size. An attachment may upload while its message waits for an earlier one. You can see both the progress and the reason for the wait. Until the first update, you’ll see a waiting or preparation status. After 30 seconds without an update, **Waiting for progress** appears alongside the last reading, if available. A new upload attempt starts its own count. The message still needs to be sent after the upload finishes.

On iPhone or Android, tap **Cancel** below an upload in a task when the action is available. In a group or direct chat, tap **Cancel send** below the message. To send the caption separately, choose **Copy text and cancel**, paste it into the message field, and review it before sending. If copying fails, your phone won’t cancel the send. Other queued messages may go out as soon as you cancel.

Group and direct chats connected to the chat service accept attachments up to 100 MB each. If you see a size warning, remove the attachment to continue editing your text. Size limits for tasks sent to a computer depend on the transfer method.

If you see **Delivery unconfirmed**, check the conversation on the other device before sending again. For a chat message marked **Sent**, **Hide local placeholder** clears the temporary entry on this phone. The message stays in chat history.

## Browse photos, videos, and documents

Tap an attachment in a message or in the message field. For a video playing in a message, tap **Open preview** below it. When you see a page count at the top, swipe left for the next item or right for the previous one. You can also tap the arrows beside the filename. Tap the image or video to bring the controls back.

When you zoom in, dragging pans the image. Zoom back out or finish annotating before swiping to another item. For PDFs and 3D models, swipe across the filename at the top so you can still drag the document or model.

When you play a video from your Mac in a message on iPhone over a slow connection, Cindy may play a smaller copy of the MP4 first. Tap **Preview · Play original** below the video to load the original from the beginning. This can take longer. To save the original, tap **Download video** without switching quality first.

Rotating your phone during a video preview keeps your playback position. When you reopen a video from your computer, the phone reuses cached sections when possible. Keep the computer online so the phone can check the file version and load any missing sections.

## Get and share files on your phone

In a task or a companion chat, ask Cindy to send the PDFs. In the file list below the reply, pictures show a thumbnail and most videos show a cover. Tap a file to preview a supported format. Swipe sideways to move between PDFs in the same group. When zoomed in, drag to pan the current page.

On phones and computers, the list shows the first five files. Expand it to see the rest. Cards link to the original file, including videos over 100 MB. Transfer and preview support depend on the connection and file format.

On the same device, video and file cards share cached copies of the original. While the version is unchanged and the copy is still available, you can save a fully cached video or replay a downloaded one without downloading it again. Connections that support range requests can fetch just the missing parts.

Tap the share icon beside a file to save or forward it. On Android, a download icon beside it opens **Save to Phone** and lets you choose a destination in the system Save As picker while keeping the original filename and extension. You can tap several files; they download one after another, each with its own progress. Tap the progress ring to cancel that file; tap again to continue from the part already downloaded. You can switch to another task while files download.

For multiple files, tap **Share / Save All**. Once the downloads finish, choose a destination in the system share sheet. If the button says **ZIP**, extract the archive to get the individual originals.

If the download fails, check that the computer running the task is online and the original files are still there, then tap share again. Companion attachments already synced to the cloud remain available when that computer goes offline.

When you select messages to share in a task, you can tap **Share text** beside **Share image** to export the selected messages as a `.md` file through the system share sheet.

## Save a group chat attachment on your phone

Tap the file card in the group message. If your phone can’t preview the file, such as an Excel workbook, tap **Export / Share** below the notice. Use the system menu to save the file or open it in another app; on Android, you can also tap **Save to Phone** to pick a destination directly. Supported PDF, text, web page, and image previews also offer **Save to Phone**. A filename in the message text may be plain text.

If the download fails, tap **Export / Share** again after you reconnect. If access is denied, check that your current account still has access to the group and the attachment.

## Start a task on Apple Watch

If your iPhone build includes the watch app, sign in on iPhone and connect a computer first. Open Cindy on the paired watch and tap **New Task**. Dictate a request or choose a phrase. Check the text and destination computer before tapping **Send**. You can also add the task shortcut in Shortcuts and assign it to the Action button on supported models.

- Tap a task under **Needs You**, **Running**, or **Done** for a short conclusion. Tap **Open on iPhone** for the full reply. If the task doesn’t open automatically, use the Cindy Handoff banner in the iPhone app switcher.
- Dictate a reply or tap **Continue** or **Try another approach**. **Stop** requests that the computer stop the current task. Check the confirmation before assuming the action succeeded.
- Review the request in the notification. You can pick an ordinary single choice or tap **Allow Once** for a low-risk read. For email, payments, deletion, or any request marked for iPhone review, open the task on iPhone to check the full details first.
- Use **Computers** to check connections or switch devices. **Wake** appears only when a wake route is available. Offline results may be cached. Check your network and open Cindy on the paired iPhone to sync again.
- Connect headphones to hear the result from the task detail view. In **Morning Briefing**, tap **Add Health Data** and choose what to share. Task counts still work without health access. Sleep, resting heart rate, and steps stay on your watch.

## Sign in to a Linux Host by phone

Use the Host edition for your account region. If the account service offers phone login, run `./cindy-host login --method=phone --no-open` in an interactive terminal and enter your phone number. If prompted, open the link in your phone browser and complete the challenge. Copy the full resulting address, including `#cindy-captcha=` and everything after it, into the verification prompt. Enter the SMS code when prompted. Input stays hidden. Press Ctrl+C to cancel. Keep the resulting address and code private.

Run `./cindy-host serve`. In another terminal, check `./cindy-host remote status` and run `./cindy-host remote enable` if you want to enable remote control. Run `./cindy-host stop`, then restart `./cindy-host serve` with the same OS user and profile. Sign in to the same account on your phone, refresh the computer list, select this Host and send a simple task. Check that the result arrives on your phone.

## Add Agent-Net to an existing Device Link relay

If an external Caddy already owns ports 80 and 443, sign in with the original account on the computer that deployed the relay. In relay management, select **Export Agent-Net bootstrap file** on the target server row. Save `agent-net-bootstrap.json`. Export requires no SSH or redeployment. Share the file only with your relay administrator because it identifies the network and device.

Start Agent-Net with a separate data directory and `--bootstrap agent-net-bootstrap.json`. On a private container network shared with Caddy, use `--host 0.0.0.0 --port 3348` without publishing the port. Choose any available port and match it in Caddy. Substitute your domain and service names, keeping your existing Device Link upstream and other routes. Use `handle` to preserve the full path. Caddy forwards WebSocket upgrades.

```caddyfile
relay.example.com {
    handle /api/agent-net/* {
        reverse_proxy agent-net:3348
    }
    handle {
        reverse_proxy device-link:47820
    }
}
```

Check that your original devices communicate over Device Link. Connect an authorized Agent-Net client and refresh the device list. Verify that `/api/agent-net/directory` returns 200 with the expected devices and `/api/agent-net/ws` upgrades with 101. Send a task between devices, then repeat with the original Device Link client.
