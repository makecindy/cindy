---
id: voice-input
title: Using voice input (dictation)
summary: Dictate with the global shortcut, the composer mic button, or by holding the composer; configure voice service, language, microphone, shortcut, refinement, dictionary, voiceprint filter, and sounds in Settings > Voice Input.
tab: voice-input
---
Voice input lets you dictate instead of typing. The recognized text goes into the Cindy composer you're typing in, or, when another app is in front, is typed into that app's focused text field.

**Starting and stopping:**

- **Desktop keyboard** — press **Option+Space** on macOS or **Ctrl+Shift+Space** on Windows or Linux X11. Speak while holding the shortcut for at least 450 ms. Release any key in the combination to finish dictation. To dictate hands-free, tap the shortcut once and tap it again to finish. You can change the shortcut in **Settings > Voice Input**. On Wayland, set a shortcut there and focus a Cindy input field to use it.
- **External keyboard on a phone or tablet** — focus the message field in a new or existing task and use **Ctrl+Shift+Space**. Release after a hold to insert the transcript, or tap twice for hands-free dictation. Review the text and send it when ready.
- **Composer mic button** — click **Start voice input** in the message composer; click again to stop.
- **Hold the composer** — press and hold the left mouse button inside the composer for a moment to start; release to stop and insert the text.
- Recording starts right away when you trigger it. Audio captured while the recognition service is still connecting is kept (about 60 seconds is buffered) and sent once it connects, so the beginning of your speech isn't lost.
- Outside Cindy, a small overlay shows the live transcript. **Finish and input** inserts it; **Close and discard** cancels. If Cindy can't type into the current app, the overlay keeps the text with a **Copy** button.

**Settings > Voice Input:**

- **Service source → Voice service** — **Cindy official service** (default; uses your Cindy sign-in) or **Custom voice service** (choose a recognition model that uses its own credentials, or **Custom realtime ASR** with your own WebSocket URL, model, and API key; **Test connection** checks it). When you're not signed in, use a custom service.
- **Basics:**
  - **Language** — **Auto** (default) / Simplified Chinese / Traditional Chinese / English / Japanese / Korean / Spanish. The China edition defaults to Simplified Chinese. There's no free-form locale field.
  - **Microphone** — **Auto** (system default) or a specific device.
  - **Shortcut** — click to record a new one: a key combination, a standalone F1–F24 key, or (macOS) holding Left/Right Command, Option, Control, or Fn. **Clear** removes it. Cindy rejects shortcuts that conflict with system or common editing shortcuts.
- **Refinement:**
  - **Voice refinement** (on by default) — cleans up punctuation, terminology, and spoken phrasing. Turn it off to use the raw recognition result.
  - **Contextual terms** — with voice refinement and the Cindy official service, the desktop chat composer checks the project folder name, current agent, and latest completed assistant reply for terms in your dictionary or a short built-in vocabulary. It sends up to eight matching terms as priority hints to supported recognition models. This step sends only the matches. Turn off voice refinement to disable these extra hints.
  - **Refinement rules** — editable instructions for your preferred style (they guide cleanup only; the model won't answer or expand content).
  - **Custom dictionary** — add names, product terms, and jargon, optionally with **Often misheard as** variants; **Import CSV** (one term per row) adds many at once. Filter by **All** / **Auto-added** / **Manual**.
  - **Auto-learning** (on by default) — when you correct dictated words by hand, Cindy records candidates and adds them to the dictionary after repeated evidence. Learning from edits in other apps is macOS-only.
  - **Sync across my devices** (on by default) — merges your dictionary between your computers that are online at the same time, device to device, without storing it on a server.
- **Preferences:**
  - **Mute during voice input** (on by default) — temporarily mutes system audio and restores it afterwards. The start cue finishes before muting, and capture isn't interrupted. Not supported on Linux.
  - **Fast voice activation** (off by default) — keeps the microphone ready briefly after use so recording starts about 100 ms sooner; the mic is released after 30 minutes without use.
  - **Sound cues** (on by default) — short sounds when voice input starts and ends.
- **Voiceprint filter → Recognize my voice** (off by default) — record your voiceprint (read three short passages) so only your voice is transcribed. The first use downloads a recognition model. **Strictness**: Relaxed / Standard / Strict. While recording, a short **Ignored someone else's voice** note appears each time a stretch of speech is filtered out; if your own words keep getting dropped, lower the strictness or record the voiceprint again. The voiceprint stays encrypted on this computer.
- **Offline recognition → Offline voice recognition** (off by default) — turning it on downloads an on-device recognition model (about 230 MB, SenseVoice-Small by FunAudioLLM). Once it's downloaded, dictation keeps working on this computer when the network or the voice service is unavailable; your voice isn't uploaded. **Always recognize on this computer** then keeps all recognition local; with the Cindy service, voice refinement is off in that mode.
- **Usage** — duration, count, and estimated cost, plus **Recent transcripts** you can copy or delete.

**Permissions (macOS):**

- **Microphone** — required. The page shows **Granted** or a **Grant** button.
- **Shortcut listener** (Input Monitoring) — needed only for Fn, standalone Command / Option / Control, and standalone F1–F24 shortcuts. Regular key combinations don't need it.
- **Automatic input** (Accessibility) — lets voice input type into other apps, read nearby text for refinement context, and learn from your edits there.
  On macOS 27.3 and later the permission link opens **System & App Protection Override**. Select the running Cindy app and review the requested scope. If you allow Cindy to control only chosen apps, voice input still types into those apps; in any other app it tells you that app isn't allowed and keeps the text for you to copy.

**Notes:**

- If Cindy reports "Too many voice requests", wait a moment before trying again.
- If the shortcut can't be registered (for example, another app or input method already uses it), the page shows a warning; pick a different shortcut.
- If the connection drops mid-dictation, the text recognized so far is kept — in the composer, or in the overlay with a copy button — instead of being discarded. That text isn't refined.
