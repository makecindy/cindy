import type {
  PhoneToWatchEvent,
  WatchAudioCodec,
  WatchAudioMode,
  WatchAudioRoute,
  WatchCallSnapshot,
  WatchCompanionSummary,
  WatchPhoneProximity,
  WatchToPhoneCommand,
  WatchTranscriptItem,
  WatchUnavailableReason,
  WatchVoiceErrorCode,
  WatchVoicePhase,
  WatchWristState,
} from './protocol';

export type WatchVoiceTimerId =
  | 'phone_reconnect_grace'
  | 'wrist_muted_idle'
  | 'audio_interruption_grace';

export type WatchVoiceHapticKind = 'connected' | 'barge_in' | 'reconnecting' | 'ended' | 'error';

export type WatchVoiceEffect =
  | { type: 'send_command'; command: WatchToPhoneCommand }
  | { type: 'start_capture'; sampleRate: number; codec: WatchAudioCodec; route: WatchAudioRoute }
  | { type: 'stop_capture' }
  | { type: 'set_capture_muted'; muted: boolean }
  | { type: 'stop_playback' }
  | { type: 'play_cue'; kind: 'connected' | 'disconnect' | 'reconnected' }
  | { type: 'play_haptic'; kind: WatchVoiceHapticKind }
  | { type: 'schedule_timer'; id: WatchVoiceTimerId; delayMs: number }
  | { type: 'cancel_timer'; id: WatchVoiceTimerId };

export type WatchVoiceSessionState = {
  phase: WatchVoicePhase;
  callId: string | null;
  audioMode: WatchAudioMode;
  negotiatedCodec: WatchAudioCodec;
  phoneProximity: WatchPhoneProximity;
  phoneAccountReady: boolean;
  unavailableReason: WatchUnavailableReason;
  wristState: WatchWristState;
  lowPowerUi: boolean;
  emitLiveLevels: boolean;
  route: WatchAudioRoute;
  audioInterrupted: boolean;
  muted: boolean;
  level: number;
  speechActive: boolean;
  playbackGeneration: number;
  inputGeneration: number;
  activePlaybackItemId: string | null;
  activePlaybackPlayedMs: number;
  companions: WatchCompanionSummary[];
  selectedCompanionId: string;
  activeCompanionName: string;
  activeHostName: string;
  liveDraft: string;
  transcript: WatchTranscriptItem[];
  reconnecting: { attempt: number; maxAttempts: number; source: 'phone_link' | 'realtime' } | null;
  exitCountdownSeconds: number | null;
  speakerFiltered: boolean;
  canResumeWhenPhoneReturns: boolean;
  error: WatchVoiceErrorCode | null;
};

export type WatchVoiceInputEvent =
  | { type: 'proximity_changed'; proximity: WatchPhoneProximity }
  | { type: 'wrist_changed'; state: WatchWristState }
  | { type: 'route_changed'; route: WatchAudioRoute }
  | { type: 'select_companion'; companionId: string }
  | { type: 'user_start_call'; companionId?: string; audioMode?: WatchAudioMode; startRequestId?: string }
  | { type: 'user_toggle_mute' }
  | { type: 'user_manual_interrupt' }
  | { type: 'user_end_call' }
  | { type: 'mic_permission_denied' }
  | { type: 'local_vad_speech'; active: boolean; level: number }
  | { type: 'local_barge_in' }
  | { type: 'local_audio_error'; error?: WatchVoiceErrorCode }
  | { type: 'local_playback_progress'; itemId: string; playedMs: number; level: number; finished: boolean }
  | { type: 'audio_interrupted_began' }
  | { type: 'audio_interrupted_ended'; shouldResume: boolean }
  | { type: 'phone_event'; event: PhoneToWatchEvent }
  | { type: 'timer_fired'; id: WatchVoiceTimerId };

export type WatchVoiceMachineConfig = {
  /** Grace window before a mid-call iPhone Bluetooth/reachability drop pauses the call. */
  phoneReconnectGraceMs?: number;
  /** Safety timeout to pause & release mic if muted while wrist stays lowered. */
  wristMutedIdlePauseMs?: number;
  /** Maximum duration to wait for watchOS audio interruption resume (e.g. phone call / Siri). */
  audioInterruptionGraceMs?: number;
  preferredCodec?: WatchAudioCodec;
};

const DEFAULT_PHONE_RECONNECT_GRACE_MS = 12_000;
const DEFAULT_WRIST_MUTED_IDLE_PAUSE_MS = 60_000;
const DEFAULT_AUDIO_INTERRUPTION_GRACE_MS = 15_000;

export function isWatchCallLivePhase(phase: WatchVoicePhase): boolean {
  return (
    phase === 'connecting' ||
    phase === 'listening' ||
    phase === 'thinking' ||
    phase === 'preparing' ||
    phase === 'speaking' ||
    phase === 'reconnecting'
  );
}

export function createInitialWatchVoiceState(
  overrides: Partial<WatchVoiceSessionState> = {},
): WatchVoiceSessionState {
  return {
    phase: 'idle',
    callId: null,
    audioMode: 'watch_audio',
    negotiatedCodec: 'ima_adpcm',
    phoneProximity: 'nearby_paired_unreachable',
    phoneAccountReady: false,
    unavailableReason: 'connecting',
    wristState: 'raised',
    lowPowerUi: false,
    emitLiveLevels: true,
    route: 'watch_speaker',
    audioInterrupted: false,
    muted: false,
    level: 0,
    speechActive: false,
    playbackGeneration: 0,
    inputGeneration: 0,
    activePlaybackItemId: null,
    activePlaybackPlayedMs: 0,
    companions: [],
    selectedCompanionId: '',
    activeCompanionName: 'Cindy',
    activeHostName: '',
    liveDraft: '',
    transcript: [],
    reconnecting: null,
    exitCountdownSeconds: null,
    speakerFiltered: false,
    canResumeWhenPhoneReturns: false,
    error: null,
    ...overrides,
  };
}

/**
 * Pure, deterministic state machine for Apple Watch realtime bidirectional voice calls.
 *
 * Designed around real watchOS constraints:
 * - V1 runs through paired iPhone WatchConnectivity -> MobileVoiceCallHost -> Device-Link/Agent-Net -> Desktop.
 * - Explicitly distinguishes iPhone nearby vs unreachable vs away (never fabricates standalone direct voice).
 * - Preserves live calls across wrist lowering while shedding high-frequency UI/level work.
 * - Immediately stops local Watch audio on barge-in (sub-round-trip latency) and fences stale downlink frames
 *   via monotonic `playbackGeneration`.
 */
export class WatchVoiceSessionMachine {
  private state: WatchVoiceSessionState;
  private readonly phoneReconnectGraceMs: number;
  private readonly wristMutedIdlePauseMs: number;
  private readonly audioInterruptionGraceMs: number;
  private readonly preferredCodec: WatchAudioCodec;
  private phaseBeforePhoneDrop: WatchVoicePhase | null = null;
  private watchStartRequestId?: string;
  private phaseBeforeAudioInterrupt: WatchVoicePhase | null = null;
  private mutedBeforeAudioInterrupt = false;
  private captureRunning = false;

  constructor(
    initial: Partial<WatchVoiceSessionState> = {},
    config: WatchVoiceMachineConfig = {},
  ) {
    this.phoneReconnectGraceMs = config.phoneReconnectGraceMs ?? DEFAULT_PHONE_RECONNECT_GRACE_MS;
    this.wristMutedIdlePauseMs = config.wristMutedIdlePauseMs ?? DEFAULT_WRIST_MUTED_IDLE_PAUSE_MS;
    this.audioInterruptionGraceMs =
      config.audioInterruptionGraceMs ?? DEFAULT_AUDIO_INTERRUPTION_GRACE_MS;
    this.preferredCodec = config.preferredCodec ?? 'ima_adpcm';
    this.state = createInitialWatchVoiceState({
      negotiatedCodec: this.preferredCodec,
      ...initial,
    });
  }

  getState(): WatchVoiceSessionState {
    return this.state;
  }

  isCaptureRunning(): boolean {
    return this.captureRunning;
  }

  /**
   * Returns true if an incoming downlink binary audio frame belongs to the active
   * Watch audio playback generation and should be fed to the Watch jitter buffer.
   */
  shouldAcceptDownlinkFrame(generation: number): boolean {
    if (this.state.audioMode !== 'watch_audio') return false;
    if (!isWatchCallLivePhase(this.state.phase)) return false;
    if (this.state.phase === 'reconnecting' || this.state.audioInterrupted) return false;
    return generation === this.state.playbackGeneration;
  }

  /** Returns true when Watch mic frames should be uploaded to iPhone. */
  shouldStreamUplink(): boolean {
    return (
      this.captureRunning &&
      this.state.audioMode === 'watch_audio' &&
      !this.state.muted &&
      !this.state.audioInterrupted &&
      this.state.phoneProximity === 'nearby_reachable' &&
      (this.state.phase === 'listening' ||
        this.state.phase === 'thinking' ||
        this.state.phase === 'preparing' ||
        this.state.phase === 'speaking')
    );
  }

  dispatch(input: WatchVoiceInputEvent): {
    state: WatchVoiceSessionState;
    effects: WatchVoiceEffect[];
  } {
    const effects: WatchVoiceEffect[] = [];
    switch (input.type) {
      case 'proximity_changed':
        this.handleProximityChanged(input.proximity, effects);
        break;
      case 'wrist_changed':
        this.handleWristChanged(input.state, effects);
        break;
      case 'route_changed':
        this.handleRouteChanged(input.route, effects);
        break;
      case 'select_companion':
        this.handleSelectCompanion(input.companionId, effects);
        break;
      case 'user_start_call':
        this.handleUserStartCall(input.companionId, input.audioMode, input.startRequestId, effects);
        break;
      case 'user_toggle_mute':
        this.handleUserToggleMute(effects);
        break;
      case 'user_manual_interrupt':
        this.handleInterrupt('manual', effects);
        break;
      case 'local_barge_in':
        this.handleInterrupt('barge_in', effects);
        break;
      case 'user_end_call':
        this.handleUserEndCall('user', effects);
        break;
      case 'mic_permission_denied':
        this.failCall('mic_permission', effects);
        break;
      case 'local_audio_error':
        this.handleLocalAudioError(effects, input.error);
        break;
      case 'local_vad_speech':
        this.handleLocalVadSpeech(input.active, input.level);
        break;
      case 'local_playback_progress':
        this.handleLocalPlaybackProgress(input, effects);
        break;
      case 'audio_interrupted_began':
        this.handleAudioInterruptedBegan(effects);
        break;
      case 'audio_interrupted_ended':
        this.handleAudioInterruptedEnded(input.shouldResume, effects);
        break;
      case 'phone_event':
        this.handlePhoneEvent(input.event, effects);
        break;
      case 'timer_fired':
        this.handleTimerFired(input.id, effects);
        break;
    }
    return { state: this.state, effects };
  }

  private patch(next: Partial<WatchVoiceSessionState>): void {
    this.state = { ...this.state, ...next };
  }

  private ensureCapture(running: boolean, effects: WatchVoiceEffect[]): void {
    if (running === this.captureRunning) return;
    this.captureRunning = running;
    if (running) {
      effects.push({
        type: 'start_capture',
        sampleRate: 16_000,
        codec: this.state.negotiatedCodec,
        route: this.state.route,
      });
    } else {
      effects.push({ type: 'stop_capture' });
    }
  }

  private syncWristMutedTimer(effects: WatchVoiceEffect[]): void {
    const shouldArm =
      isWatchCallLivePhase(this.state.phase) &&
      this.state.muted &&
      this.state.wristState !== 'raised';
    if (shouldArm) {
      effects.push({
        type: 'schedule_timer',
        id: 'wrist_muted_idle',
        delayMs: this.wristMutedIdlePauseMs,
      });
    } else {
      effects.push({ type: 'cancel_timer', id: 'wrist_muted_idle' });
    }
  }

  private handleProximityChanged(
    proximity: WatchPhoneProximity,
    effects: WatchVoiceEffect[],
  ): void {
    const prev = this.state.phoneProximity;
    if (prev === proximity) return;

    this.patch({ phoneProximity: proximity });

    if (proximity === 'nearby_reachable') {
      effects.push({ type: 'cancel_timer', id: 'phone_reconnect_grace' });
      const wasPhoneReconnecting =
        this.state.phase === 'reconnecting' && this.state.reconnecting?.source === 'phone_link';
      if (wasPhoneReconnecting) {
        const restoredPhase = this.phaseBeforePhoneDrop ?? 'listening';
        this.phaseBeforePhoneDrop = null;
        this.patch({
          phase: restoredPhase,
          reconnecting: null,
          error: null,
          canResumeWhenPhoneReturns: false,
        });
        if (this.state.audioMode === 'watch_audio' && !this.state.audioInterrupted) {
          this.ensureCapture(true, effects);
          if (this.state.muted) {
            effects.push({ type: 'set_capture_muted', muted: true });
          }
        }
        effects.push({ type: 'play_cue', kind: 'reconnected' });
        effects.push({ type: 'play_haptic', kind: 'connected' });
      } else if (
        this.state.phase === 'error' &&
        (this.state.error === 'phone_away' ||
          this.state.error === 'phone_unreachable' ||
          this.state.error === 'phone_not_paired')
      ) {
        this.patch({
          phase: 'idle',
          error: null,
          unavailableReason: this.state.phoneAccountReady ? 'ready' : 'connecting',
        });
      }
      effects.push({ type: 'send_command', command: { type: 'sync_roster' } });
      return;
    }

    // Lost iPhone reachability
    if (isWatchCallLivePhase(this.state.phase)) {
      if (proximity === 'not_paired' || proximity === 'app_not_installed') {
        this.failCall('phone_not_paired', effects);
        return;
      }
      // Mid-call Bluetooth/reachability drop: enter bounded grace window rather than dropping instantly.
      if (this.state.phase !== 'reconnecting') {
        this.phaseBeforePhoneDrop =
          this.state.phase === 'speaking' || this.state.phase === 'preparing'
            ? 'listening'
            : this.state.phase;
      }
      this.ensureCapture(false, effects);
      effects.push({ type: 'stop_playback' });
      effects.push({ type: 'play_cue', kind: 'disconnect' });
      effects.push({ type: 'play_haptic', kind: 'reconnecting' });
      effects.push({
        type: 'schedule_timer',
        id: 'phone_reconnect_grace',
        delayMs: this.phoneReconnectGraceMs,
      });
      this.patch({
        phase: 'reconnecting',
        activePlaybackItemId: null,
        activePlaybackPlayedMs: 0,
        level: 0,
        speechActive: false,
        reconnecting: { attempt: 1, maxAttempts: 1, source: 'phone_link' },
        canResumeWhenPhoneReturns: true,
        unavailableReason: proximity === 'away_standalone' ? 'phoneAway' : 'connectionFailed',
      });
      return;
    }

    // Idle / paused / error state when iPhone moves away
    if (proximity === 'away_standalone') {
      this.patch({ unavailableReason: 'phoneAway' });
    } else if (proximity === 'not_paired' || proximity === 'app_not_installed') {
      this.patch({ unavailableReason: 'connectionFailed' });
    }
  }

  private handleWristChanged(wristState: WatchWristState, effects: WatchVoiceEffect[]): void {
    if (this.state.wristState === wristState) return;
    const lowPowerUi = wristState !== 'raised';
    this.patch({
      wristState,
      lowPowerUi,
      emitLiveLevels: !lowPowerUi,
      ...(lowPowerUi ? { level: 0 } : {}),
    });

    // Notify iPhone so iPhone can suppress high-frequency level pushes while wrist is down.
    if (this.state.phoneProximity === 'nearby_reachable') {
      effects.push({
        type: 'send_command',
        command: {
          type: 'wrist_state',
          state: wristState,
          ...(this.state.callId ? { callId: this.state.callId } : {}),
        },
      });
    }

    // Active calls STAY ALIVE across wrist lowering (critical for hands-free talking while walking);
    // only a prolonged muted + wrist-lowered window arms the safety pause timer.
    this.syncWristMutedTimer(effects);
  }

  private handleRouteChanged(route: WatchAudioRoute, effects: WatchVoiceEffect[]): void {
    if (this.state.route === route) return;
    this.patch({ route });
    if (this.state.phoneProximity === 'nearby_reachable') {
      effects.push({
        type: 'send_command',
        command: {
          type: 'audio_route_changed',
          ...(this.state.callId ? { callId: this.state.callId } : {}),
          route,
          interrupted: this.state.audioInterrupted,
        },
      });
    }
  }

  private handleSelectCompanion(companionId: string, effects: WatchVoiceEffect[]): void {
    const trimmed = companionId.trim();
    if (!trimmed) return;
    const matched = this.state.companions.find((c) => c.id === trimmed);
    this.patch({
      selectedCompanionId: trimmed,
      ...(matched
        ? { activeCompanionName: matched.name, activeHostName: matched.hostName ?? '' }
        : {}),
    });
    if (this.state.phoneProximity === 'nearby_reachable') {
      effects.push({
        type: 'send_command',
        command: { type: 'select_companion', companionId: trimmed },
      });
    }
  }

  private handleUserStartCall(
    companionId: string | undefined,
    requestedMode: WatchAudioMode | undefined,
    startRequestId: string | undefined,
    effects: WatchVoiceEffect[],
  ): void {
    const audioMode = requestedMode ?? this.state.audioMode;

    if (
      this.state.phoneProximity === 'not_paired' ||
      this.state.phoneProximity === 'app_not_installed'
    ) {
      this.failCall('phone_not_paired', effects);
      return;
    }
    if (this.state.phoneProximity === 'away_standalone') {
      this.failCall('phone_away', effects);
      return;
    }
    if (this.state.phoneProximity !== 'nearby_reachable') {
      this.failCall('phone_unreachable', effects);
      return;
    }
    if (!this.state.phoneAccountReady && this.state.unavailableReason === 'signIn') {
      this.failCall('phone_sign_in_required', effects);
      return;
    }

    const targetId = companionId?.trim() || this.state.selectedCompanionId || undefined;
    const matched = targetId
      ? this.state.companions.find((c) => c.id === targetId)
      : undefined;

    this.phaseBeforePhoneDrop = null;
    this.phaseBeforeAudioInterrupt = null;
    this.watchStartRequestId = startRequestId;
    this.patch({
      phase: 'connecting',
      callId: null,
      audioMode,
      muted: false,
      level: 0,
      speechActive: false,
      audioInterrupted: false,
      reconnecting: null,
      exitCountdownSeconds: null,
      speakerFiltered: false,
      canResumeWhenPhoneReturns: false,
      error: null,
      liveDraft: '',
      ...(matched
        ? {
            selectedCompanionId: matched.id,
            activeCompanionName: matched.name,
            activeHostName: matched.hostName ?? '',
          }
        : {}),
    });

    effects.push({ type: 'cancel_timer', id: 'phone_reconnect_grace' });
    effects.push({ type: 'cancel_timer', id: 'wrist_muted_idle' });
    effects.push({
      type: 'send_command',
      command: {
        type: 'start_call',
        ...(startRequestId ? { startRequestId } : {}),
        ...(targetId ? { companionId: targetId } : {}),
        audioMode,
        preferredCodec: this.preferredCodec,
        wristState: this.state.wristState,
      },
    });
  }

  private handleUserToggleMute(effects: WatchVoiceEffect[]): void {
    if (!isWatchCallLivePhase(this.state.phase) || !this.state.callId) return;
    const nextMuted = !this.state.muted;
    this.patch({
      muted: nextMuted,
      ...(nextMuted ? { level: 0, speechActive: false } : {}),
    });
    if (this.state.audioMode === 'watch_audio') {
      effects.push({ type: 'set_capture_muted', muted: nextMuted });
    }
    if (this.state.phoneProximity === 'nearby_reachable') {
      effects.push({
        type: 'send_command',
        command: { type: 'set_muted', callId: this.state.callId, muted: nextMuted },
      });
    }
    this.syncWristMutedTimer(effects);
  }

  private handleInterrupt(reason: 'barge_in' | 'manual', effects: WatchVoiceEffect[]): void {
    if (!this.state.callId) return;
    if (
      this.state.phase !== 'speaking' &&
      this.state.phase !== 'preparing' &&
      this.state.phase !== 'thinking'
    ) {
      return;
    }
    const nextGeneration = this.state.playbackGeneration + 1;
    const position = this.state.activePlaybackItemId
      ? {
          itemId: this.state.activePlaybackItemId,
          playedMs: this.state.activePlaybackPlayedMs,
        }
      : undefined;

    // Immediately silence Watch playback without waiting for iPhone/Desktop RTT.
    effects.push({ type: 'stop_playback' });
    effects.push({ type: 'play_haptic', kind: 'barge_in' });
    if (this.state.phoneProximity === 'nearby_reachable') {
      effects.push({
        type: 'send_command',
        command: {
          type: 'interrupt',
          callId: this.state.callId,
          reason,
          playbackGeneration: nextGeneration,
          ...(position ? { position } : {}),
        },
      });
    }
    this.patch({
      phase: 'listening',
      playbackGeneration: nextGeneration,
      activePlaybackItemId: null,
      activePlaybackPlayedMs: 0,
      level: 0,
      speechActive: reason === 'barge_in',
    });
  }

  private handleUserEndCall(
    reason: 'user' | 'wrist_idle' | 'audio_error',
    effects: WatchVoiceEffect[],
  ): void {
    const callId = this.state.callId;
    const wasLive = isWatchCallLivePhase(this.state.phase);
    this.phaseBeforePhoneDrop = null;
    this.phaseBeforeAudioInterrupt = null;
    this.ensureCapture(false, effects);
    effects.push({ type: 'stop_playback' });
    effects.push({ type: 'cancel_timer', id: 'phone_reconnect_grace' });
    effects.push({ type: 'cancel_timer', id: 'wrist_muted_idle' });
    effects.push({ type: 'cancel_timer', id: 'audio_interruption_grace' });
    if (callId && this.state.phoneProximity === 'nearby_reachable') {
      effects.push({
        type: 'send_command',
        command: { type: 'end_call', callId, reason },
      });
    } else if (!callId && this.watchStartRequestId && this.state.phoneProximity === 'nearby_reachable') {
      effects.push({ type: 'send_command', command: { type: 'cancel_start', startRequestId: this.watchStartRequestId } });
    }
    this.watchStartRequestId = undefined;
    if (wasLive) {
      effects.push({ type: 'play_haptic', kind: 'ended' });
    }
    this.patch({
      phase: reason === 'wrist_idle' ? 'paused' : 'idle',
      callId: null,
      muted: false,
      level: 0,
      speechActive: false,
      audioInterrupted: false,
      playbackGeneration: this.state.playbackGeneration + 1,
      activePlaybackItemId: null,
      activePlaybackPlayedMs: 0,
      reconnecting: null,
      exitCountdownSeconds: null,
      speakerFiltered: false,
      canResumeWhenPhoneReturns: false,
      error: null,
    });
  }

  private handleLocalAudioError(effects: WatchVoiceEffect[], error: WatchVoiceErrorCode = 'microphone'): void {
    const callId = this.state.callId;
    if (callId && this.state.phoneProximity === 'nearby_reachable') {
      effects.push({
        type: 'send_command',
        command: { type: 'end_call', callId, reason: 'audio_error' },
      });
    }
    this.failCall(error, effects);
  }

  private handleLocalVadSpeech(active: boolean, level: number): void {
    if (!isWatchCallLivePhase(this.state.phase) || this.state.muted) return;
    const nextLevel = this.state.emitLiveLevels && this.state.phase === 'listening' ? level : 0;
    if (this.state.speechActive !== active || this.state.level !== nextLevel) {
      this.patch({ speechActive: active, level: nextLevel });
    }
  }

  private handleLocalPlaybackProgress(
    input: Extract<WatchVoiceInputEvent, { type: 'local_playback_progress' }>,
    effects: WatchVoiceEffect[],
  ): void {
    if (!this.state.callId || this.state.audioMode !== 'watch_audio') return;
    if (!isWatchCallLivePhase(this.state.phase)) return;

    if (input.finished) {
      if (this.state.activePlaybackItemId === input.itemId || this.state.phase === 'speaking') {
        this.patch({
          phase: 'listening',
          activePlaybackItemId: null,
          activePlaybackPlayedMs: 0,
          level: 0,
        });
      }
    } else {
      this.patch({
        phase: 'speaking',
        activePlaybackItemId: input.itemId,
        activePlaybackPlayedMs: input.playedMs,
        level: this.state.emitLiveLevels ? input.level : 0,
      });
    }

    if (this.state.phoneProximity === 'nearby_reachable') {
      effects.push({
        type: 'send_command',
        command: {
          type: 'playback_progress',
          callId: this.state.callId,
          itemId: input.itemId,
          playbackGeneration: this.state.playbackGeneration,
          playedMs: input.playedMs,
          level: this.state.emitLiveLevels ? input.level : 0,
          finished: input.finished,
        },
      });
    }
  }

  private handleAudioInterruptedBegan(effects: WatchVoiceEffect[]): void {
    if (!isWatchCallLivePhase(this.state.phase) || this.state.audioMode !== 'watch_audio') return;
    if (this.state.audioInterrupted) return;
    this.phaseBeforeAudioInterrupt =
      this.state.phase === 'speaking' || this.state.phase === 'preparing'
        ? 'listening'
        : this.state.phase;
    this.mutedBeforeAudioInterrupt = this.state.muted;
    this.ensureCapture(false, effects);
    effects.push({ type: 'stop_playback' });
    effects.push({
      type: 'schedule_timer',
      id: 'audio_interruption_grace',
      delayMs: this.audioInterruptionGraceMs,
    });
    this.patch({
      audioInterrupted: true,
      activePlaybackItemId: null,
      activePlaybackPlayedMs: 0,
      level: 0,
      speechActive: false,
    });
    if (this.state.phoneProximity === 'nearby_reachable') {
      effects.push({
        type: 'send_command',
        command: {
          type: 'audio_route_changed',
          ...(this.state.callId ? { callId: this.state.callId } : {}),
          route: this.state.route,
          interrupted: true,
        },
      });
    }
  }

  private handleAudioInterruptedEnded(
    shouldResume: boolean,
    effects: WatchVoiceEffect[],
  ): void {
    if (!this.state.audioInterrupted) return;
    effects.push({ type: 'cancel_timer', id: 'audio_interruption_grace' });
    if (!shouldResume) {
      this.patch({ audioInterrupted: false });
      this.handleUserEndCall('audio_error', effects);
      return;
    }
    const restoredPhase = this.phaseBeforeAudioInterrupt ?? 'listening';
    this.phaseBeforeAudioInterrupt = null;
    this.patch({
      audioInterrupted: false,
      phase: restoredPhase,
      muted: this.mutedBeforeAudioInterrupt,
    });
    if (isWatchCallLivePhase(restoredPhase) && this.state.audioMode === 'watch_audio') {
      this.ensureCapture(true, effects);
      if (this.mutedBeforeAudioInterrupt) {
        effects.push({ type: 'set_capture_muted', muted: true });
      }
    }
    if (this.state.phoneProximity === 'nearby_reachable') {
      effects.push({
        type: 'send_command',
        command: {
          type: 'audio_route_changed',
          ...(this.state.callId ? { callId: this.state.callId } : {}),
          route: this.state.route,
          interrupted: false,
        },
      });
    }
  }

  private handlePhoneEvent(event: PhoneToWatchEvent, effects: WatchVoiceEffect[]): void {
    switch (event.type) {
      case 'snapshot': {
        const nextCodec: WatchAudioCodec = event.capabilities.supportedCodecs.includes(
          this.preferredCodec,
        )
          ? this.preferredCodec
          : event.capabilities.supportedCodecs[0] ?? 'pcm16';
        const selected = event.companions.find((c) => c.id === event.selectedCompanionId);
        this.patch({
          phoneAccountReady: event.phoneAccountReady,
          unavailableReason: event.reason,
          companions: event.companions,
          selectedCompanionId: event.selectedCompanionId,
          negotiatedCodec: nextCodec,
          ...(selected
            ? { activeCompanionName: selected.name, activeHostName: selected.hostName ?? '' }
            : {}),
        });
        if (event.call) {
          this.applyPhoneCallSnapshot(event.call, effects);
        } else if (this.state.callId) {
          this.watchStartRequestId = undefined;
          this.ensureCapture(false, effects);
          effects.push({ type: 'stop_playback' });
          effects.push({ type: 'cancel_timer', id: 'phone_reconnect_grace' });
          effects.push({ type: 'cancel_timer', id: 'audio_interruption_grace' });
          this.patch({
            phase: 'idle',
            callId: null,
            muted: false,
            level: 0,
            speechActive: false,
            reconnecting: null,
            exitCountdownSeconds: null,
            activePlaybackItemId: null,
            activePlaybackPlayedMs: 0,
            playbackGeneration: 0,
            inputGeneration: 0,
            audioInterrupted: false,
          });
        }
        return;
      }
      case 'call_state':
        this.applyPhoneCallSnapshot(event.call, effects);
        return;
      case 'transcript':
        if (!this.state.callId || this.state.callId === event.callId) {
          this.patch({
            liveDraft: event.liveDraft,
            transcript: event.items,
          });
        }
        return;
      case 'stop_playback':
        if (event.callId !== this.state.callId || event.playbackGeneration <= this.state.playbackGeneration) return;
        effects.push({ type: 'stop_playback' });
        this.patch({
          playbackGeneration: event.playbackGeneration,
          activePlaybackItemId: null,
          activePlaybackPlayedMs: 0,
          ...(this.state.phase === 'speaking' || this.state.phase === 'preparing'
            ? { phase: 'listening', level: 0 }
            : {}),
        });
        return;
      case 'audio_cue':
        if (this.state.callId && event.callId !== this.state.callId) return;
        effects.push({ type: 'play_cue', kind: event.kind });
        if (event.kind === 'connected' || event.kind === 'reconnected') {
          effects.push({ type: 'play_haptic', kind: 'connected' });
        } else if (event.kind === 'disconnect') {
          effects.push({ type: 'play_haptic', kind: 'reconnecting' });
        }
        return;
      case 'pong':
        return;
    }
  }

  private applyPhoneCallSnapshot(call: WatchCallSnapshot, effects: WatchVoiceEffect[]): void {
    if (call.startRequestId && call.startRequestId !== this.watchStartRequestId) return;
    if (call.phase === 'error') this.watchStartRequestId = undefined;
    const prevPhase = this.state.phase;
    const callChanged = this.state.callId !== call.callId;
    const audioChanged = callChanged || call.audioMode !== this.state.audioMode;
    const playbackGeneration = callChanged
      ? call.playbackGeneration
      : Math.max(this.state.playbackGeneration, call.playbackGeneration);
    const resetPlayback = audioChanged || playbackGeneration !== this.state.playbackGeneration ||
      call.phase === 'reconnecting' || !isWatchCallLivePhase(call.phase);
    if (audioChanged) {
      this.ensureCapture(false, effects);
      effects.push({ type: 'cancel_timer', id: 'phone_reconnect_grace' });
      effects.push({ type: 'cancel_timer', id: 'audio_interruption_grace' });
    }
    const isNowLive = isWatchCallLivePhase(call.phase);
    const shouldCapture =
      isNowLive &&
      call.audioMode === 'watch_audio' &&
      call.phase !== 'connecting' &&
      call.phase !== 'reconnecting' &&
      (audioChanged || !this.state.audioInterrupted);

    if (resetPlayback) {
      effects.push({ type: 'stop_playback' });
    }

    this.patch({
      callId: call.callId,
      phase: call.phase,
      audioMode: call.audioMode,
      activeCompanionName: call.companionName || this.state.activeCompanionName,
      activeHostName: call.hostName ?? this.state.activeHostName,
      muted: call.muted,
      level: this.state.emitLiveLevels ? call.level : 0,
      playbackGeneration,
      inputGeneration: callChanged ? call.inputGeneration : Math.max(this.state.inputGeneration, call.inputGeneration),
      ...(audioChanged ? { audioInterrupted: false, canResumeWhenPhoneReturns: false } : {}),
      reconnecting: call.reconnecting,
      exitCountdownSeconds: call.exitCountdownSeconds,
      speakerFiltered: call.speakerFiltered,
      error: call.error,
      ...(resetPlayback
        ? { activePlaybackItemId: null, activePlaybackPlayedMs: 0, speechActive: false }
        : {}),
    });

    this.ensureCapture(shouldCapture, effects);
    if (shouldCapture) {
      effects.push({ type: 'set_capture_muted', muted: call.muted });
    }
    this.syncWristMutedTimer(effects);

    if (prevPhase === 'connecting' && call.phase === 'listening') {
      effects.push({ type: 'play_haptic', kind: 'connected' });
    } else if (call.phase === 'error' && prevPhase !== 'error') {
      effects.push({ type: 'play_haptic', kind: 'error' });
    } else if (call.phase === 'idle' && isWatchCallLivePhase(prevPhase)) {
      effects.push({ type: 'play_haptic', kind: 'ended' });
    }
  }

  private handleTimerFired(id: WatchVoiceTimerId, effects: WatchVoiceEffect[]): void {
    switch (id) {
      case 'phone_reconnect_grace': {
        if (
          this.state.phase !== 'reconnecting' ||
          this.state.reconnecting?.source !== 'phone_link'
        ) {
          return;
        }
        const error: WatchVoiceErrorCode =
          this.state.phoneProximity === 'away_standalone' ? 'phone_away' : 'phone_unreachable';
        this.phaseBeforePhoneDrop = null;
        this.ensureCapture(false, effects);
        effects.push({ type: 'stop_playback' });
        effects.push({ type: 'play_haptic', kind: 'error' });
        this.patch({
          phase: 'paused',
          reconnecting: null,
          level: 0,
          speechActive: false,
          canResumeWhenPhoneReturns: true,
          error,
        });
        return;
      }
      case 'wrist_muted_idle': {
        if (
          isWatchCallLivePhase(this.state.phase) &&
          this.state.muted &&
          this.state.wristState !== 'raised'
        ) {
          this.handleUserEndCall('wrist_idle', effects);
        }
        return;
      }
      case 'audio_interruption_grace': {
        if (this.state.audioInterrupted) {
          this.patch({ audioInterrupted: false });
          this.handleUserEndCall('audio_error', effects);
        }
        return;
      }
    }
  }

  private failCall(error: WatchVoiceErrorCode, effects: WatchVoiceEffect[]): void {
    this.phaseBeforePhoneDrop = null;
    this.phaseBeforeAudioInterrupt = null;
    this.ensureCapture(false, effects);
    effects.push({ type: 'stop_playback' });
    effects.push({ type: 'cancel_timer', id: 'phone_reconnect_grace' });
    effects.push({ type: 'cancel_timer', id: 'wrist_muted_idle' });
    effects.push({ type: 'cancel_timer', id: 'audio_interruption_grace' });
    effects.push({ type: 'play_haptic', kind: 'error' });
    this.patch({
      phase: 'error',
      callId: null,
      muted: false,
      level: 0,
      speechActive: false,
      audioInterrupted: false,
      activePlaybackItemId: null,
      activePlaybackPlayedMs: 0,
      reconnecting: null,
      exitCountdownSeconds: null,
      canResumeWhenPhoneReturns: error === 'phone_away' || error === 'phone_unreachable',
      error,
    });
  }
}
