import { WatchAudioChunker, type WatchAudioChunkerOptions } from './audioChunker';
import {
  decodeImaAdpcmPacket,
  encodeImaAdpcmPacket,
  measurePcm16Energy,
} from './codec';
import {
  decodeBase64ToBytes,
  decodeWatchAudioFrame,
  encodeBytesToBase64,
  encodeWatchAudioFrame,
  parsePhoneToWatchEvent,
  parseWatchToPhoneCommand,
  WATCH_AUDIO_FLAG_BARGE_IN,
  WATCH_AUDIO_FLAG_DONE,
  WATCH_AUDIO_FLAG_SILENCE_DTX,
  WATCH_AUDIO_FLAG_SPEECH_ACTIVE,
  WATCH_AUDIO_MAX_PACKET_BYTES,
  WATCH_CONTROL_PROTOCOL_VERSION,
  WATCH_VOICE_PROTOCOL_VERSION,
  type PhoneToWatchEvent,
  type WatchApprovalDecision,
  type WatchAudioCodec,
  type WatchAudioFrame,
  type WatchAudioMode,
  type WatchAudioRoute,
  type WatchPhoneProximity,
  type WatchToPhoneCommand,
  type WatchVoiceSelection,
  type WatchWristState,
} from './protocol';
import {
  WatchStandaloneAuthManager,
  type WatchStandaloneAuthStorage,
} from './standaloneRelay';
import {
  WatchVoiceSessionMachine,
  type WatchVoiceEffect,
  type WatchVoiceHapticKind,
  type WatchVoiceMachineConfig,
  type WatchVoiceSessionState,
  type WatchVoiceTimerId,
} from './stateMachine';
import type { NativeWatchVoice, WatchReachabilityStatus } from './native';

export type WatchJitterBufferChunk = {
  itemId: string;
  seq: number;
  generation: number;
  sampleRate: number;
  pcm16: Uint8Array;
  durationMs: number;
  done: boolean;
};

/**
 * Bounded downlink jitter buffer for Apple Watch streaming playback.
 * Absorbs WatchConnectivity Bluetooth jitter before starting playback, orders chunks
 * by sequence number, caps maximum queued audio latency, and drops everything on
 * barge-in / generation bump.
 */
export class WatchPlaybackJitterBuffer {
  private readonly prebufferMs: number;
  private readonly maxQueuedMs: number;
  private generation = 0;
  private itemId: string | null = null;
  private primed = false;
  private queued: WatchJitterBufferChunk[] = [];
  private queuedMs = 0;
  private queuedBytes = 0;
  private playedMs = 0;
  overflowed = false;

  constructor(options: { prebufferMs?: number; maxQueuedMs?: number } = {}) {
    this.prebufferMs = options.prebufferMs ?? 80;
    this.maxQueuedMs = options.maxQueuedMs ?? 120_000;
  }

  enqueue(frame: WatchAudioFrame): boolean {
    if (frame.direction !== 'downlink') return false;
    if (frame.generation < this.generation) return false;
    if (frame.generation > this.generation) {
      this.reset(frame.generation);
    }
    if (this.overflowed) return false;
    const pcm16 =
      frame.codec === 'ima_adpcm'
        ? decodeImaAdpcmPacket(frame.payload)
        : frame.payload;
    if (!pcm16) return false;

    const done = (frame.flags & WATCH_AUDIO_FLAG_DONE) !== 0;
    const durationMs =
      pcm16.byteLength > 0
        ? Math.round((pcm16.byteLength / 2 / frame.sampleRate) * 1_000)
        : 0;
    if (pcm16.byteLength > 0 || done) {
      if (this.queuedMs + durationMs > this.maxQueuedMs ||
          this.queuedBytes + pcm16.byteLength > 8 * 1_024 * 1_024 || this.queued.length >= 4_096) {
        this.overflowed = true;
        return false;
      }
      const previous = this.queued.at(-1);
      this.queued.push({
        itemId: frame.itemId || 'item',
        seq: frame.seq,
        generation: frame.generation,
        sampleRate: frame.sampleRate,
        pcm16,
        durationMs,
        done,
      });
      if (previous && previous.seq > frame.seq) this.queued.sort((left, right) => left.seq - right.seq);
      this.queuedMs += durationMs;
      this.queuedBytes += pcm16.byteLength;
      if (this.queuedMs >= this.prebufferMs || done) {
        this.primed = true;
      }
    }
    return true;
  }

  /** Pulls the next ready playback chunk once jitter prebuffer threshold is reached. */
  pullNext(): {
    chunk: WatchJitterBufferChunk;
    playedMs: number;
    level: number;
    finished: boolean;
  } | null {
    if (!this.primed || this.queued.length === 0) return null;
    const chunk = this.queued.shift()!;
    this.queuedMs = Math.max(0, this.queuedMs - chunk.durationMs);
    this.queuedBytes -= chunk.pcm16.byteLength;
    if (this.itemId !== chunk.itemId) {
      this.itemId = chunk.itemId;
      this.playedMs = 0;
    }
    this.playedMs += chunk.durationMs;
    const level = measurePcm16Energy(chunk.pcm16).level;
    const finished = chunk.done;
    if (finished && this.queued.length === 0) this.primed = false;
    return { chunk, playedMs: this.playedMs, level, finished };
  }

  stop(nextGeneration?: number): { itemId: string | null; playedMs: number } {
    const receipt = { itemId: this.itemId, playedMs: this.playedMs };
    this.reset(nextGeneration ?? this.generation + 1);
    return receipt;
  }

  reset(nextGeneration: number): void {
    this.generation = nextGeneration;
    this.itemId = null;
    this.primed = false;
    this.queued = [];
    this.queuedMs = 0;
    this.queuedBytes = 0;
    this.playedMs = 0;
    this.overflowed = false;
  }

  getStats(): {
    generation: number;
    itemId: string | null;
    queuedMs: number;
    playedMs: number;
    primed: boolean;
    queuedCount: number;
  } {
    return {
      generation: this.generation,
      itemId: this.itemId,
      queuedMs: this.queuedMs,
      playedMs: this.playedMs,
      primed: this.primed,
      queuedCount: this.queued.length,
    };
  }
}

/**
 * In-memory paired WatchConnectivity (`WCSession`) bus for end-to-end tests and
 * local Watch simulation without physical Apple Watch hardware.
 */
export class MockWatchConnectivityBus {
  private supported = true;
  private paired = true;
  private watchAppInstalled = true;
  private reachable = true;
  private phoneAway = false;
  private dropNextUplinkFrames = 0;
  private dropNextDownlinkFrames = 0;
  private latestApplicationContext: Record<string, unknown> | null = null;
  private queuedUserInfoTransfers: Array<Record<string, unknown>> = [];

  private readonly phoneReachabilityListeners = new Set<(status: WatchReachabilityStatus) => void>();
  private readonly phoneCommandListeners = new Set<(command: Record<string, unknown>) => void>();
  private readonly phoneAudioListeners = new Set<(event: { base64Frame: string }) => void>();

  private readonly watchEventListeners = new Set<(event: PhoneToWatchEvent) => void>();
  private readonly watchAudioListeners = new Set<(frame: Uint8Array) => void>();
  private readonly watchProximityListeners = new Set<(proximity: WatchPhoneProximity) => void>();

  readonly phoneNativeModule: NativeWatchVoice;

  constructor(
    initial: {
      supported?: boolean;
      paired?: boolean;
      watchAppInstalled?: boolean;
      reachable?: boolean;
      phoneAway?: boolean;
    } = {},
  ) {
    if (initial.supported !== undefined) this.supported = initial.supported;
    if (initial.paired !== undefined) this.paired = initial.paired;
    if (initial.watchAppInstalled !== undefined) this.watchAppInstalled = initial.watchAppInstalled;
    if (initial.reachable !== undefined) this.reachable = initial.reachable;
    if (initial.phoneAway !== undefined) this.phoneAway = initial.phoneAway;

    const bus = this;
    this.phoneNativeModule = {
      get supported() {
        return bus.supported;
      },
      async activate() {
        return bus.getPhoneStatus();
      },
      async getStatus() {
        return bus.getPhoneStatus();
      },
      async sendEvent(payload) {
        if (!bus.getPhoneStatus().reachable) return false;
        const parsed = parsePhoneToWatchEvent(payload);
        if (!parsed) return false;
        for (const listener of bus.watchEventListeners) listener(parsed);
        return true;
      },
      async updateApplicationContext(payload) {
        if (!bus.paired || !bus.watchAppInstalled) return false;
        bus.latestApplicationContext = payload;
        const parsed = parsePhoneToWatchEvent(payload);
        if (parsed && bus.getPhoneStatus().reachable) {
          for (const listener of bus.watchEventListeners) listener(parsed);
        }
        return true;
      },
      async transferUserInfo(payload) {
        if (!bus.paired || !bus.watchAppInstalled) return false;
        if (bus.getPhoneStatus().reachable) {
          const parsed = parsePhoneToWatchEvent(payload);
          if (parsed) {
            for (const listener of bus.watchEventListeners) listener(parsed);
          }
        } else {
          bus.queuedUserInfoTransfers.push(payload);
        }
        return true;
      },
      async sendAudioFrame(base64Frame) {
        if (!bus.getPhoneStatus().reachable) return false;
        if (bus.dropNextDownlinkFrames > 0) {
          bus.dropNextDownlinkFrames -= 1;
          return true;
        }
        const bytes = decodeBase64ToBytes(base64Frame);
        for (const listener of bus.watchAudioListeners) listener(bytes);
        return true;
      },
      addListener(eventName, callback) {
        if (eventName === 'reachability') {
          const fn = callback as (status: WatchReachabilityStatus) => void;
          bus.phoneReachabilityListeners.add(fn);
          return { remove: () => bus.phoneReachabilityListeners.delete(fn) };
        }
        if (eventName === 'command') {
          const fn = callback as (command: Record<string, unknown>) => void;
          bus.phoneCommandListeners.add(fn);
          return { remove: () => bus.phoneCommandListeners.delete(fn) };
        }
        const fn = callback as (event: { base64Frame: string }) => void;
        bus.phoneAudioListeners.add(fn);
        return { remove: () => bus.phoneAudioListeners.delete(fn) };
      },
    };
  }

  getPhoneStatus(): WatchReachabilityStatus {
    return {
      supported: this.supported,
      paired: this.paired,
      watchAppInstalled: this.watchAppInstalled,
      reachable: this.supported && this.paired && this.watchAppInstalled && this.reachable && !this.phoneAway,
      activationState: this.supported ? 'activated' : 'notActivated',
    };
  }

  getWatchProximity(): WatchPhoneProximity {
    if (!this.supported || !this.paired) return 'not_paired';
    if (!this.watchAppInstalled) return 'app_not_installed';
    if (this.phoneAway) return 'away_standalone';
    return this.reachable ? 'nearby_reachable' : 'nearby_paired_unreachable';
  }

  setLinkState(next: {
    paired?: boolean;
    watchAppInstalled?: boolean;
    reachable?: boolean;
    phoneAway?: boolean;
  }): void {
    if (next.paired !== undefined) this.paired = next.paired;
    if (next.watchAppInstalled !== undefined) this.watchAppInstalled = next.watchAppInstalled;
    if (next.reachable !== undefined) this.reachable = next.reachable;
    if (next.phoneAway !== undefined) this.phoneAway = next.phoneAway;
    const status = this.getPhoneStatus();
    for (const listener of this.phoneReachabilityListeners) listener(status);
    const proximity = this.getWatchProximity();
    for (const listener of this.watchProximityListeners) listener(proximity);
    if (proximity === 'nearby_reachable') {
      if (this.latestApplicationContext) {
        const parsed = parsePhoneToWatchEvent(this.latestApplicationContext);
        if (parsed) {
          for (const listener of this.watchEventListeners) listener(parsed);
        }
      }
      if (this.queuedUserInfoTransfers.length > 0) {
        const pending = this.queuedUserInfoTransfers.splice(0);
        for (const item of pending) {
          const parsed = parsePhoneToWatchEvent(item);
          if (parsed) {
            for (const listener of this.watchEventListeners) listener(parsed);
          }
        }
      }
    }
  }

  dropPackets(options: { uplink?: number; downlink?: number }): void {
    if (options.uplink !== undefined) this.dropNextUplinkFrames = options.uplink;
    if (options.downlink !== undefined) this.dropNextDownlinkFrames = options.downlink;
  }

  sendCommandFromWatch(command: WatchToPhoneCommand): boolean {
    if (this.getWatchProximity() !== 'nearby_reachable') return false;
    const parsed = parseWatchToPhoneCommand(command);
    if (!parsed) return false;
    for (const listener of this.phoneCommandListeners) {
      listener(parsed as unknown as Record<string, unknown>);
    }
    return true;
  }

  sendAudioFrameFromWatch(frameBytes: Uint8Array): boolean {
    if (this.getWatchProximity() !== 'nearby_reachable') return false;
    if (this.dropNextUplinkFrames > 0) {
      this.dropNextUplinkFrames -= 1;
      return true;
    }
    const base64Frame = encodeBytesToBase64(frameBytes);
    for (const listener of this.phoneAudioListeners) listener({ base64Frame });
    return true;
  }

  onWatchEvent(listener: (event: PhoneToWatchEvent) => void): () => void {
    this.watchEventListeners.add(listener);
    if (this.latestApplicationContext) {
      const parsed = parsePhoneToWatchEvent(this.latestApplicationContext);
      if (parsed) listener(parsed);
    }
    return () => this.watchEventListeners.delete(listener);
  }

  onWatchAudioFrame(listener: (frame: Uint8Array) => void): () => void {
    this.watchAudioListeners.add(listener);
    return () => this.watchAudioListeners.delete(listener);
  }

  onWatchProximity(listener: (proximity: WatchPhoneProximity) => void): () => void {
    this.watchProximityListeners.add(listener);
    return () => this.watchProximityListeners.delete(listener);
  }
}

/**
 * Full testable simulated Apple Watch realtime voice client.
 *
 * Runs the real WatchVoiceSessionMachine, WatchAudioChunker (VAD + pre-roll +
 * hangover + DTX + barge-in), IMA-ADPCM / PCM16 binary framing, and downlink
 * jitter buffer against a MockWatchConnectivityBus.
 */
let simulatedStartSequence = 0;

export class SimulatedAppleWatchVoiceClient {
  readonly machine: WatchVoiceSessionMachine;
  readonly chunker: WatchAudioChunker;
  readonly jitterBuffer: WatchPlaybackJitterBuffer;
  readonly standaloneAuth: WatchStandaloneAuthManager;

  private readonly unsubs: Array<() => void> = [];
  private readonly timers = new Map<WatchVoiceTimerId, ReturnType<typeof setTimeout>>();
  private uplinkSeq = 0;
  private callStartMs = 0;
  readonly playedChunks: Array<{ itemId: string; pcm16: Uint8Array; sampleRate: number; playedMs: number }> = [];
  readonly cues: Array<'connected' | 'disconnect' | 'reconnected'> = [];
  readonly haptics: WatchVoiceHapticKind[] = [];
  readonly sentUplinkFrames: WatchAudioFrame[] = [];
  readonly receivedEvents: PhoneToWatchEvent[] = [];
  private droppedStaleDownlinkFrames = 0;

  constructor(
    private readonly bus: MockWatchConnectivityBus,
    options: {
      machineConfig?: WatchVoiceMachineConfig;
      chunkerOptions?: WatchAudioChunkerOptions;
      jitterBufferOptions?: { prebufferMs?: number; maxQueuedMs?: number };
      watchAppVersion?: string;
      standaloneAuthStorage?: WatchStandaloneAuthStorage;
    } = {},
  ) {
    this.machine = new WatchVoiceSessionMachine(
      { phoneProximity: bus.getWatchProximity() },
      options.machineConfig,
    );
    this.chunker = new WatchAudioChunker(options.chunkerOptions);
    this.jitterBuffer = new WatchPlaybackJitterBuffer(options.jitterBufferOptions);
    this.standaloneAuth = new WatchStandaloneAuthManager(options.standaloneAuthStorage);

    this.unsubs.push(
      bus.onWatchProximity((proximity) => {
        this.apply(this.machine.dispatch({ type: 'proximity_changed', proximity }).effects);
      }),
      bus.onWatchEvent((event) => {
        this.receivedEvents.push(event);
        if (event.type === 'standalone_auth_sync') {
          this.standaloneAuth.store(event.bundle);
        } else if (event.type === 'standalone_auth_revoke') {
          this.standaloneAuth.revoke(event.accountId);
        }
        this.apply(this.machine.dispatch({ type: 'phone_event', event }).effects);
      }),
      bus.onWatchAudioFrame((frameBytes) => {
        this.receiveDownlinkFrame(frameBytes);
      }),
    );

    // Announce Watch capabilities immediately if iPhone is reachable.
    if (bus.getWatchProximity() === 'nearby_reachable') {
      bus.sendCommandFromWatch({
        type: 'hello',
        protocolVersion: WATCH_CONTROL_PROTOCOL_VERSION,
        watchAppVersion: options.watchAppVersion ?? '0.2.0-sim',
        capabilities: {
          audioCodecs: ['ima_adpcm', 'pcm16'],
          supportsWatchAudio: true,
          supportsHardwareAec: true,
          maxPacketBytes: WATCH_AUDIO_MAX_PACKET_BYTES,
          supportsApprovals: true,
          supportsSessions: true,
          supportsStandaloneDirect: true,
          supportsVoiceSettings: true,
        },
        wristState: this.machine.getState().wristState,
        route: this.machine.getState().route,
      });
    }
  }

  getState(): WatchVoiceSessionState {
    return this.machine.getState();
  }

  getDroppedStaleDownlinkCount(): number {
    return this.droppedStaleDownlinkFrames;
  }

  startCall(options: { companionId?: string; audioMode?: WatchAudioMode } = {}): WatchVoiceSessionState {
    this.callStartMs = Date.now();
    this.uplinkSeq = 0;
    const { state, effects } = this.machine.dispatch({
      type: 'user_start_call',
      startRequestId: 'simulated-start-' + (++simulatedStartSequence),
      companionId: options.companionId,
      audioMode: options.audioMode,
    });
    this.apply(effects);
    return state;
  }

  selectCompanion(companionId: string): WatchVoiceSessionState {
    const { state, effects } = this.machine.dispatch({ type: 'select_companion', companionId });
    this.apply(effects);
    return state;
  }

  toggleMute(): WatchVoiceSessionState {
    const { state, effects } = this.machine.dispatch({ type: 'user_toggle_mute' });
    this.apply(effects);
    return state;
  }

  manualInterrupt(): WatchVoiceSessionState {
    const { state, effects } = this.machine.dispatch({ type: 'user_manual_interrupt' });
    this.apply(effects);
    return state;
  }

  endCall(): WatchVoiceSessionState {
    const { state, effects } = this.machine.dispatch({ type: 'user_end_call' });
    this.apply(effects);
    return state;
  }

  resumeCall(audioMode?: WatchAudioMode): WatchVoiceSessionState {
    const { state, effects } = this.machine.dispatch({ type: 'user_resume_call', audioMode });
    this.apply(effects);
    return state;
  }

  setVolume(volume: number): WatchVoiceSessionState {
    const { state, effects } = this.machine.dispatch({ type: 'user_set_volume', volume });
    this.apply(effects);
    return state;
  }

  createSession(options: {
    clientRequestId: string;
    deviceId?: string;
    title?: string;
    initialMessage?: string;
  }): WatchVoiceSessionState {
    const { state, effects } = this.machine.dispatch({ type: 'user_create_session', ...options });
    this.apply(effects);
    return state;
  }

  openSession(deviceId: string, sessionId: string): WatchVoiceSessionState {
    const { state, effects } = this.machine.dispatch({ type: 'user_open_session', deviceId, sessionId });
    this.apply(effects);
    return state;
  }

  sendSessionMessage(options: {
    deviceId: string;
    sessionId: string;
    text: string;
    clientId: string;
  }): WatchVoiceSessionState {
    const { state, effects } = this.machine.dispatch({ type: 'user_send_session_message', ...options });
    this.apply(effects);
    return state;
  }

  resolveApproval(options: {
    deviceId: string;
    sessionId: string;
    requestId: string;
    decision: WatchApprovalDecision;
  }): WatchVoiceSessionState {
    const { state, effects } = this.machine.dispatch({ type: 'user_resolve_approval', ...options });
    this.apply(effects);
    return state;
  }

  requestVoiceSettings(companionId?: string): WatchVoiceSessionState {
    const { state, effects } = this.machine.dispatch({
      type: 'user_request_voice_settings',
      companionId,
    });
    this.apply(effects);
    return state;
  }

  updateVoiceSettings(
    selection: WatchVoiceSelection | null,
    companionId?: string,
  ): WatchVoiceSessionState {
    const { state, effects } = this.machine.dispatch({
      type: 'user_update_voice_settings',
      companionId,
      selection,
    });
    this.apply(effects);
    return state;
  }

  requestStandaloneAuthSync(): void {
    this.bus.sendCommandFromWatch({ type: 'request_standalone_auth_sync' });
  }

  setWristState(wristState: WatchWristState): WatchVoiceSessionState {
    const { state, effects } = this.machine.dispatch({ type: 'wrist_changed', state: wristState });
    this.apply(effects);
    return state;
  }

  setAudioRoute(route: WatchAudioRoute): WatchVoiceSessionState {
    this.chunker.setRoute(route);
    const { state, effects } = this.machine.dispatch({ type: 'route_changed', route });
    this.apply(effects);
    return state;
  }

  simulateAudioInterruption(phase: 'began' | 'ended', shouldResume = true): WatchVoiceSessionState {
    const { state, effects } = this.machine.dispatch(
      phase === 'began'
        ? { type: 'audio_interrupted_began' }
        : { type: 'audio_interrupted_ended', shouldResume },
    );
    this.apply(effects);
    return state;
  }

  /**
   * Feeds 16 kHz mono PCM16 samples into the simulated Watch microphone.
   * Runs local VAD, acoustic barge-in detection, IMA-ADPCM/PCM16 framing, and
   * transmits uplink frames to iPhone over the MockWatchConnectivityBus.
   */
  feedMicrophonePcm16(pcmBytes: Uint8Array): { bargeInTriggered: boolean; sentFrames: number } {
    if (!this.machine.shouldStreamUplink()) {
      return { bargeInTriggered: false, sentFrames: 0 };
    }
    const current = this.machine.getState();
    this.chunker.setAssistantSpeaking(current.phase === 'speaking' || current.phase === 'preparing');
    const result = this.chunker.pushPcm16(pcmBytes);

    if (result.bargeInTriggered) {
      this.apply(this.machine.dispatch({ type: 'local_barge_in' }).effects);
    } else {
      this.apply(
        this.machine.dispatch({
          type: 'local_vad_speech',
          active: result.speechActive,
          level: result.level,
        }).effects,
      );
    }

    let sentFrames = 0;
    const latest = this.machine.getState();
    const codec: WatchAudioCodec = latest.negotiatedCodec;
    for (const chunk of result.chunks) {
      let flags = 0;
      if (chunk.speechActive) flags |= WATCH_AUDIO_FLAG_SPEECH_ACTIVE;
      if (chunk.bargeIn) flags |= WATCH_AUDIO_FLAG_BARGE_IN;
      if (chunk.dtxSilence) flags |= WATCH_AUDIO_FLAG_SILENCE_DTX;

      const payload = chunk.dtxSilence
        ? new Uint8Array(0)
        : codec === 'ima_adpcm'
          ? encodeImaAdpcmPacket(chunk.pcm16)
          : chunk.pcm16;

      const frameObj: WatchAudioFrame = {
        version: WATCH_VOICE_PROTOCOL_VERSION,
        direction: 'uplink',
        codec,
        flags,
        sampleRate: 16_000,
        seq: this.uplinkSeq++,
        generation: latest.inputGeneration,
        timestampMs: Math.max(0, Date.now() - this.callStartMs),
        itemId: '',
        payload,
      };
      const encoded = encodeWatchAudioFrame(frameObj);
      if (this.bus.sendAudioFrameFromWatch(encoded)) {
        this.sentUplinkFrames.push(frameObj);
        sentFrames += 1;
      }
    }
    return { bargeInTriggered: result.bargeInTriggered, sentFrames };
  }

  /** Drains one or all ready chunks from the simulated Watch speaker jitter buffer. */
  drainPlayback(maxChunks = Number.POSITIVE_INFINITY): number {
    let drained = 0;
    while (drained < maxChunks) {
      const next = this.jitterBuffer.pullNext();
      if (!next) break;
      drained += 1;
      this.playedChunks.push({
        itemId: next.chunk.itemId,
        pcm16: next.chunk.pcm16,
        sampleRate: next.chunk.sampleRate,
        playedMs: next.playedMs,
      });
      this.apply(
        this.machine.dispatch({
          type: 'local_playback_progress',
          itemId: next.chunk.itemId,
          playedMs: next.playedMs,
          level: next.level,
          finished: next.finished,
        }).effects,
      );
    }
    return drained;
  }

  dispose(): void {
    for (const unsub of this.unsubs.splice(0)) unsub();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private receiveDownlinkFrame(bytes: Uint8Array): void {
    const frame = decodeWatchAudioFrame(bytes);
    if (!frame || frame.direction !== 'downlink') return;
    if (!this.machine.shouldAcceptDownlinkFrame(frame.generation)) {
      this.droppedStaleDownlinkFrames += 1;
      return;
    }
    if (!this.jitterBuffer.enqueue(frame) && this.jitterBuffer.overflowed) {
      this.apply(this.machine.dispatch({ type: 'local_audio_error', error: 'connection' }).effects);
    }
  }

  private apply(effects: WatchVoiceEffect[]): void {
    for (const effect of effects) {
      switch (effect.type) {
        case 'send_command':
          this.bus.sendCommandFromWatch(effect.command);
          break;
        case 'start_capture':
          this.chunker.setRoute(effect.route);
          this.chunker.setMuted(false);
          break;
        case 'stop_capture':
          this.chunker.reset();
          break;
        case 'set_capture_muted':
          this.chunker.setMuted(effect.muted);
          break;
        case 'stop_playback':
          this.jitterBuffer.stop(this.machine.getState().playbackGeneration);
          this.chunker.setAssistantSpeaking(false);
          break;
        case 'play_cue':
          this.cues.push(effect.kind);
          break;
        case 'play_haptic':
          this.haptics.push(effect.kind);
          break;
        case 'schedule_timer': {
          const prev = this.timers.get(effect.id);
          if (prev) clearTimeout(prev);
          this.timers.set(
            effect.id,
            setTimeout(() => {
              this.timers.delete(effect.id);
              this.apply(this.machine.dispatch({ type: 'timer_fired', id: effect.id }).effects);
            }, effect.delayMs),
          );
          break;
        }
        case 'cancel_timer': {
          const prev = this.timers.get(effect.id);
          if (prev) {
            clearTimeout(prev);
            this.timers.delete(effect.id);
          }
          break;
        }
      }
    }
  }
}
