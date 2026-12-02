# Mobile Companion Realtime Voice Call Protocol Compatibility

**Date:** 2026-11-30
**Scope:** Mobile companion realtime voice call over Device-Link (official + self-hosted relay) and Agent-Net encrypted peer sessions.

## Wire Surface

1. **Invoke channel:** `device-link:voice:call` (`DL_VOICE_CALL_CHANNEL`)
   - Registered in `REMOTE_INVOKE_ALLOWLIST` (same-account controllers only; explicitly excluded from `SHARED_TASK_INVOKE_ALLOWLIST` and `PROVIDER_SHARE_INVOKE_ALLOWLIST`).
   - Request payload is a single tagged object (`RemoteVoiceCallRequest`) with `op` in:
     - `probe`: `{ op: 'probe', botId, sessionId }`
     - `get-settings`: `{ op: 'get-settings', botId }` (returns desktop-hosted available realtime models—including Cindy AI `cindy/realtime`, `cindy/realtime-pro`, and local BYOK models—with system voices, current/previous selection including optional OpenAI Realtime `speed`, and resolved default; zero secrets)
     - `set-settings`: `{ op: 'set-settings', botId, selection: RemoteVoiceCallSelection | null }` (validates companion ownership, optional OpenAI Realtime `speed` within `0.25–1.5`, and desktop connection eligibility before persisting and returning refreshed settings; older mobile clients omitting `speed` stay compatible and use Desktop's default)
     - `start`: `{ op: 'start', callId, botId, sessionId, locale? }`
     - `audio`: `{ op: 'audio', callId, inputGeneration, pcmBase64 }` (base64 PCM16 mono 16 kHz, bounded to `REMOTE_VOICE_CALL_AUDIO_MAX_BYTES = 32_000`)
     - `set-muted`: `{ op: 'set-muted', callId, muted }`
     - `interrupt`: `{ op: 'interrupt', callId, position?: { itemId, playedMs }, throughResponse?: number }` (mobile returns the native playback position and the interrupted response boundary)
     - `set-question`: `{ op: 'set-question', callId, pending }`
     - `ping`: `{ op: 'ping', callId }`
     - `end`: `{ op: 'end', callId }`
   - Priority & Agent-Net lane mapping:
     - `isInteractiveInvoke` returns `true` for live voice ops (`start`/`audio`/`set-muted`/`interrupt`/`set-question`/`ping`/`end`), automatically mapping them to Agent-Net's highest-priority `'control'` lane (`agentNetSessionLane`).
     - `bypassInvokeScheduling` returns `true` for `ping`, `interrupt`, and `end` so keepalives, barge-ins, and hangups never queue behind background reads.
     - `AgentNetSessionLinks` excludes ephemeral `audio` and `ping` frames from stale replay on session interruption (`continuable = false`), preventing stale PCM audio from being replayed after a network handover.
   - Timeout overrides: `start` = 30 s, `audio` / `ping` = 8 s; channel is marked circuit-breaker neutral (`BREAKER_NEUTRAL_INVOKE_CHANNELS`) on both Desktop and Mobile.

2. **Push event channel:** `device-link:voice:call:event` (`DL_VOICE_CALL_EVENT_CHANNEL`)
   - Payload shape (`RemoteVoiceCallPushPayload`): `{ callId, event }`, carrying `call-record`, `draft`, `utterance`, `realtime-input-start`, `realtime-utterance`, `realtime-thinking`, `realtime-interrupt`, `realtime-audio-chunk` (coalesced 24 kHz mono PCM16, ~100 ms chunks), `realtime-reconnecting`, `realtime-reconnected`, `speaker-filtered`, `error`, and `ended`.
   - `encodePushTransfer` skips synchronous raw-DEFLATE compression for `realtime-audio-chunk` frames so streaming PCM stays low-latency and low-CPU on both Device-Link and Agent-Net.
   - Mobile `routeFrame` restricts `DL_VOICE_CALL_EVENT_CHANNEL` to same-account peers (`!isScopedPeer`) and dispatches before diagnostic push recording so raw audio and transcripts never enter push logs.

## Compatibility & Degradation Matrix

| Mobile Client | Desktop Host | Self-Hosted Relay / Agent-Net | Behavior |
| --- | --- | --- | --- |
| New binary (full-duplex `XdtMobileRealtimeAudio`) | New Desktop (`RemoteVoiceCallBridge`) | Official Relay, Self-Hosted Relay, or Agent-Net | Full realtime voice call with hardware AEC, 24 kHz streaming playback, live subtitles, auto-reconnect, and task handoff. |
| New JS OTA on **older native binary** (pre-full-duplex) | New Desktop | Any | `isMobileVoiceCallAudioSupported()` detects missing native `enqueuePlayback`/`stopPlayback` methods and surfaces a clear upgrade prompt (`unsupported_native`) without breaking dictation or crashing. |
| New Mobile | **Older Desktop** (without `DL_VOICE_CALL_CHANNEL`) | Any | Older Desktop rejects with `CHANNEL_NOT_ALLOWED`; Mobile classifies as `unsupported_host` and prompts the user to update Desktop. |
| Older Mobile | New Desktop | Any | Older Mobile never invokes `DL_VOICE_CALL_CHANNEL`; zero impact on existing sessions or dictation. |
| Any | New Desktop | **Unupgraded Self-Hosted Relay** | Relay forwards opaque `invoke` / `push` envelopes blindly without channel inspection; verified via `@cindy/device-link-relay` `interop`. |

## Cold-Update Boundary & Rollout Order

- Native full-duplex AEC capture and 24 kHz streaming playback live in `apps/mobile/modules/xdt-mobile-realtime-audio` (iOS & Android) and therefore require a native app store / build update (cold update). JS OTA bundles check `isMobileVoiceCallAudioSupported()` at runtime and degrade cleanly on older native binaries.
- CarPlay-enabled iOS builds (`CINDY_MOBILE_CARPLAY=1`) reuse the exact same `device-link:voice:call` / `device-link:voice:call:event` wire protocol and `local-db:bots:get` canonical-session lookup with zero additional wire channels or Desktop/Host changes. `XdtMobileRealtimeAudioModule.swift` adds an optional `allowBackground` start flag plus dynamic `setAllowBackground(allow)` honored only when `voiceProcessing` is enabled (so ordinary dictation and non-CarPlay phone calls remain foreground-only while active CarPlay calls—and phone calls while CarPlay is connected—continue across iPhone screen lock), scopes `VoiceProcessingIO` / `.voiceChat` fallbacks to CarPlay / `.carAudio` routes, and pauses/resumes across brief `.began` → `.ended(.shouldResume)` `AVAudioSession` interruptions with monotonic chunk indexing.
- Apple Watch companion voice & V2 full experience (`apps/mobile/src/watch-voice/`, iOS-only `CindyWatchVoice` WatchConnectivity module, and opt-in `CINDY_MOBILE_WATCH=1` watchOS App + `CindyWatchWidgets` Complication extension) likewise reuse existing `device-link:voice:call` / `device-link:voice:call:event`, `local-db:bots:get`, `local-db:sessions:list`, `local-db:messages:list`, `maker:create-session`, `maker:input:enqueue`, `maker:get-pending-interactions`, and `maker:resolve-interaction` with zero new Device-Link channels, zero Desktop changes, and zero self-hosted relay upgrades. Watch↔iPhone audio continues using `"CW"` v1 binary frames (4:1 self-contained IMA-ADPCM, 16 kHz), while control messages evolve append-only (`WATCH_CONTROL_PROTOCOL_VERSION = 2`, accepting `>= 1`) to add session summaries/creation/detail/dictation, deduplicated permission approvals (enforcing Mobile's high-risk `canAlwaysAllow` guard on authoritative host state), voice settings (`get-settings` / `set-settings`), one-tap Resume after audio interruption, and Watch Keychain standalone auth sync/revocation (strictly official Bearer relay only; self-hosted relay never receives official Bearer tokens). Older iOS binaries lacking `CindyWatchVoice` degrade to a no-op via `requireOptionalNativeModule` (and older V1 binaries lacking `transferUserInfo` fall back to `sendEvent`), Android runtime fingerprint is unchanged, and older Desktop hosts reject cleanly with `CHANNEL_NOT_ALLOWED` (`unsupported_host`). See [docs/research/apple-watch-voice-first-version.md](../../research/apple-watch-voice-first-version.md) and [docs/research/apple-watch-v2-complete-experience.md](../../research/apple-watch-v2-complete-experience.md).
- Rollout order: Desktop Host and Mobile can ship independently in either order; full functionality activates once both sides (and a full-duplex Mobile native build) are installed. No self-hosted relay upgrade is required.

### Apple Watch task detail refresh

- A visible companion task detail adds an optional `focusId` to `open_session`. The iPhone echoes it at the top level of `session_detail`; `close_session` releases only that focus. The Watch checks device, task, and focus before displaying a tagged response. Disconnection releases the phone's focus, and a visible Watch view reopens it on reconnect.
- The phone reuses the existing task completion signal and the existing eight-message read for the focused task. An accepted dictation or a completed turn marks only that task dirty. One read is active and at most one refresh is pending; closing or hiding the view prevents new reads, and responses for an old focus are discarded. Refresh does not reread permissions, start polling, or add a Device-Link request type. The standalone relay does not gain a task completion subscription from this change.
- Older watches without `focusId` still get a one-shot detail read. Older phones ignore `close_session` and return untagged details; the Watch accepts those only for the visible device and task. No protocol version bump, Host change, or relay upgrade is needed.
