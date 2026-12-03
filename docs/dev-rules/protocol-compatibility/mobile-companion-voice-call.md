# Mobile Companion Realtime Voice Call Protocol Compatibility

**Date:** 2026-11-30 (Updated 2026-12-03: universal task sessions, global voice settings, companion overrides, remote speech/TTS mode, BYOK `gemini-live`, and voice call opening prompt cue/greeting)
**Scope:** Mobile voice calls (companions and ordinary local tasks; realtime and speech/TTS modes) over Device-Link (official + self-hosted relay) and Agent-Net encrypted peer sessions.

## Wire Surface

1. **Invoke channel:** `device-link:voice:call` (`DL_VOICE_CALL_CHANNEL`)
   - Registered in `REMOTE_INVOKE_ALLOWLIST` (same-account controllers only; explicitly excluded from `SHARED_TASK_INVOKE_ALLOWLIST` and `PROVIDER_SHARE_INVOKE_ALLOWLIST`).
   - Request payload is a single tagged object (`RemoteVoiceCallRequest`) with `op` in:
     - `probe`: `{ op: 'probe', botId?, sessionId }` (`botId` omitted for ordinary local task sessions; empty string `''` remains rejected; returns `{ ok, mode?, modelName?, voice?, reason? }`)
     - `get-settings`: `{ op: 'get-settings', botId? }` (`botId` omitted queries global settings; returns v1 fields plus append-only v2 fields: `speechModels`, `globalMode`, `globalModeCustomized`, `globalRealtimeSelection`, `globalSpeechSelection`, `resolvedSpeechDefault`, `sentencePlayback`, `sentencePlaybackCustomized`, `openingGreeting`, `openingGreetingCustomized`, `playInteractionSound`, `companionOverride`, `effectiveMode`, `voiceOverrideFallback`, and optional `estimatedPerMinute?: { currency, min, max, rangeLabel, source? }` on each `RemoteVoiceCallModelOption` when Desktop computed a live per-minute Gateway tariff estimate; zero secrets)
     - `get-voices`: `{ op: 'get-voices', providerId?, agent?, modelId, protocol? }` (append-only v2 op; queries TTS voices for a desktop-configured speech model without leaking credentials)
     - `set-settings` (three backward-compatible variants):
       - v1 companion full selection: `{ op: 'set-settings', botId, selection: RemoteVoiceCallSelection | null }` (retained for older mobile clients; an accepted write replaces the simplified override for that companion so the full selection takes effect)
       - v2 companion override: `{ op: 'set-settings', botId, override: RemoteVoiceCallCompanionOverride | null }` (stores mode and/or compatible voice override only; optional speechProtocol binds a speech voice to the effective synthesis protocol)
       - v2 global settings: `{ op: 'set-settings', scope: 'global', mode?, realtimeSelection?, speechSelection?, sentencePlayback?, openingGreeting?, playInteractionSound? }` (sparse patch; `null` clears an override to restore default; `playInteractionSound` updates the shared interaction sound cue boolean)
     - `start`: `{ op: 'start', callId, botId?, sessionId, locale? }` (`botId` omitted for ordinary local tasks; returns `{ callId, inputGeneration, mode?, protocol, modelName, voice, playInteractionSound?, openingGreeting? }`; runs either realtime or desktop-orchestrated speech/TTS mode reusing the same 16 kHz uplink / 24 kHz downlink PCM channels)
     - `play-opening-greeting`: `{ op: 'play-opening-greeting', callId }` (append-only v2 op; triggered once by the client strictly after native mic open and entry sound cue complete, when `start` reported `openingGreeting: true` and client accessibility policy permits; idempotent per call on Desktop Main, never runs on reconnect/unmute/question-pending/after user speech)
     - `audio`: `{ op: 'audio', callId, inputGeneration, pcmBase64 }` (base64 PCM16 mono 16 kHz, bounded to `REMOTE_VOICE_CALL_AUDIO_MAX_BYTES = 32_000`)
     - `finish-utterance`: `{ op: 'finish-utterance', callId }` (append-only v2 op; flushes the current ASR utterance immediately in remote `speech` mode)
     - `set-muted`: `{ op: 'set-muted', callId, muted }`
     - `interrupt`: `{ op: 'interrupt', callId, position?: { itemId, playedMs }, throughResponse?: number }` (mobile returns the native playback position and the interrupted response boundary)
       - In speech/TTS mode, an explicit stop omits `throughResponse`. It stops playback for the active reply and any task result already streaming. Subsequent record updates still reach the phone. A request carrying `throughResponse` acknowledges a stop sent by the host to an older client and leaves current playback alone.
     - `set-question`: `{ op: 'set-question', callId, pending }`
     - `ping`: `{ op: 'ping', callId }`
     - `end`: `{ op: 'end', callId }`
   - Companion overrides accept an optional `realtimeModelKey` from the selecting client, using the same provider/agent/model identity as speech overrides. New hosts preserve an existing binding when an older client resends the same voice and protocol without a key. Unbound DashScope realtime custom voices fall back to the global voice until selected again. Older peers can omit or ignore this field.
   - The remote TTS catalog lists PCM-capable routes. Desktop-local MP3-only routes remain saved and usable on Desktop; mobile probe and start report `model_unavailable` before starting ASR or synthesis.
   - Priority & Agent-Net lane mapping:
     - `isInteractiveInvoke` returns `true` for live voice ops (`start`/`play-opening-greeting`/`audio`/`finish-utterance`/`set-muted`/`interrupt`/`set-question`/`ping`/`end`), automatically mapping them to Agent-Net's highest-priority `'control'` lane (`agentNetSessionLane`).
     - `bypassInvokeScheduling` returns `true` for `ping`, `interrupt`, and `end` so keepalives, barge-ins, and hangups never queue behind background reads.
     - `AgentNetSessionLinks` excludes ephemeral `audio` and `ping` frames from stale replay on session interruption (`continuable = false`), preventing stale PCM audio from being replayed after a network handover.
   - Timeout overrides: `start` = 30 s, `audio` / `ping` = 8 s; channel is marked circuit-breaker neutral (`BREAKER_NEUTRAL_INVOKE_CHANNELS`) on both Desktop and Mobile.

2. **Push event channel:** `device-link:voice:call:event` (`DL_VOICE_CALL_EVENT_CHANNEL`)
   - Payload shape (`RemoteVoiceCallPushPayload`): `{ callId, event }`, carrying `call-record`, `draft`, `utterance`, `realtime-input-start`, `realtime-utterance`, `realtime-thinking`, `realtime-interrupt`, `realtime-audio-chunk` (coalesced 24 kHz mono PCM16, ~100 ms chunks), `realtime-reconnecting`, `realtime-reconnected`, `speaker-filtered`, `error`, and `ended`.
   - `encodePushTransfer` skips synchronous raw-DEFLATE compression for `realtime-audio-chunk` frames so streaming PCM stays low-latency and low-CPU on both Device-Link and Agent-Net.
   - Mobile `routeFrame` restricts `DL_VOICE_CALL_EVENT_CHANNEL` to same-account peers (`!isScopedPeer`) and dispatches before diagnostic push recording so raw audio and transcripts never enter push logs.

Remote speech/TTS keeps playback running through acoustic onset and empty recognition. A finalized non-empty conversational utterance stops the prior reply and starts a new turn. Question-card answers still follow the question-card route.

In speech/TTS mode, the phone and bridge use the same whole-utterance matcher for hang-up commands and farewells. The bridge forwards the recognized utterance for the phone to handle and skips model submission for voice controls.

## Compatibility & Degradation Matrix

| Mobile Client | Desktop Host | Self-Hosted Relay / Agent-Net | Behavior |
| --- | --- | --- | --- |
| New binary (full-duplex `XdtMobileRealtimeAudio`) | New Desktop (`RemoteVoiceCallBridge`) | Official Relay, Self-Hosted Relay, or Agent-Net | Full realtime voice call with hardware AEC, 24 kHz streaming playback, live subtitles, auto-reconnect, and task handoff. |
| New JS OTA on **older native binary** (pre-full-duplex) | New Desktop | Any | `isMobileVoiceCallAudioSupported()` detects missing native `enqueuePlayback`/`stopPlayback` methods and surfaces a clear upgrade prompt (`unsupported_native`) without breaking dictation or crashing. |
| New Mobile | **Older Desktop** (without `DL_VOICE_CALL_CHANNEL`) | Any | Older Desktop rejects with `CHANNEL_NOT_ALLOWED`; Mobile classifies as `unsupported_host` and prompts the user to update Desktop. |
| New Mobile (v2 ordinary session / `/settings/voice`) | **Older Desktop** (v1 `DL_VOICE_CALL_CHANNEL`, requires `botId`) | Any | Companion voice calls & v1 companion settings sheet degrade seamlessly to v1 behavior; ordinary-session start (`invalid_request`) and global `/settings/voice` (missing `globalMode`) cleanly classify as `unsupported_host` and prompt Desktop upgrade. |
| Older Mobile (v1 companion-only) | New Desktop (v2) | Any | New Desktop accepts v1 `{ op: 'get-settings', botId }` and `{ op: 'set-settings', botId, selection }` and populates all v1 response fields unchanged; older mobile ignores append-only v2 response keys (including `models[].estimatedPerMinute`). |
| New Mobile (live per-minute pricing) | **Older Desktop** (without `models[].estimatedPerMinute`) | Any | `parseRemoteVoiceSettingsResult` treats `estimatedPerMinute` as optional (and drops malformed values without rejecting `models`); Mobile UI falls back cleanly to static per-minute estimates for `cindy/realtime` and `cindy/realtime-pro`. |
| Older Mobile (pre-`gemini-live`) / New Mobile | New Desktop (`gemini-live` BYOK) / **Older Desktop** | Any | Desktop hosts carry Gemini `systemVoices` in `models[]` so older mobile renders options without crashing; selecting `gemini-live` against an older Desktop host rejects cleanly via `parseRemoteVoiceCallRequest` (`invalid_request`) without corrupting saved preferences. |
| New Mobile (opening prompt) | **Older Desktop** (without `openingGreeting` / `playInteractionSound` / `play-opening-greeting`) | Any | `start` omits `openingGreeting` so Mobile skips `play-opening-greeting` (zero wasted RPCs) and defaults `playInteractionSound` to `true`; `/settings/voice` hides the unsupported switches cleanly. |
| Older Mobile (pre-opening-prompt) | New Desktop | Any | Older Mobile ignores append-only `openingGreeting`/`playInteractionSound` response fields and never invokes `play-opening-greeting`; existing calls behave unchanged. |
| Older Mobile (pre-voice-call) | New Desktop | Any | Older Mobile never invokes `DL_VOICE_CALL_CHANNEL`; zero impact on existing sessions or dictation. |
| Any | New Desktop | **Unupgraded Self-Hosted Relay** | Relay forwards opaque `invoke` / `push` envelopes blindly without channel inspection; verified via `@cindy/device-link-relay` `interop`. |

## Cold-Update Boundary & Rollout Order

- Native full-duplex AEC capture and 24 kHz streaming playback live in `apps/mobile/modules/xdt-mobile-realtime-audio` (iOS & Android) and therefore require a native app store / build update (cold update). JS OTA bundles check `isMobileVoiceCallAudioSupported()` at runtime and degrade cleanly on older native binaries.
- CarPlay-enabled iOS builds (`CINDY_MOBILE_CARPLAY=1`) reuse the exact same `device-link:voice:call` / `device-link:voice:call:event` wire protocol and `local-db:bots:get` canonical-session lookup with zero additional wire channels or Desktop/Host changes. `XdtMobileRealtimeAudioModule.swift` adds an optional `allowBackground` start flag plus dynamic `setAllowBackground(allow)` honored only when `voiceProcessing` is enabled (so ordinary dictation and non-CarPlay phone calls remain foreground-only while active CarPlay calls—and phone calls while CarPlay is connected—continue across iPhone screen lock), scopes `VoiceProcessingIO` / `.voiceChat` fallbacks to CarPlay / `.carAudio` routes, and pauses/resumes across brief `.began` → `.ended(.shouldResume)` `AVAudioSession` interruptions with monotonic chunk indexing.
- Apple Watch companion voice (`apps/mobile/src/watch-voice/`, iOS-only `CindyWatchVoice` WatchConnectivity module, and opt-in `CINDY_MOBILE_WATCH=1` watchOS target) likewise reuses the exact same `device-link:voice:call` / `device-link:voice:call:event` wire protocol and `local-db:bots:get` lookup with zero new Device-Link channels, Desktop changes, or self-hosted relay upgrades. Watch↔iPhone audio runs over local WatchConnectivity using versioned `"CW"` binary frames (4:1 self-contained IMA-ADPCM, 16 kHz) bridged into `MobileVoiceCallHost`; older iOS binaries lacking `CindyWatchVoice` degrade to a no-op via `requireOptionalNativeModule`, Android runtime fingerprint is unchanged, and older Desktop hosts reject cleanly with `CHANNEL_NOT_ALLOWED` (`unsupported_host`). See [docs/research/apple-watch-voice-first-version.md](../../research/apple-watch-voice-first-version.md).
- Rollout order: Desktop Host and Mobile can ship independently in either order; full functionality activates once both sides (and a full-duplex Mobile native build) are installed. No self-hosted relay upgrade is required.
