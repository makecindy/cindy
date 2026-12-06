import type {
  MobileRealtimeAudioChunk,
  MobileVoiceCallAudioHandle,
} from '@/session/mobileRealtimeAudio';
import {
  decodeImaAdpcmPacket,
  encodeImaAdpcmPacket,
  resamplePcm16Linear,
} from './codec';
import {
  decodeBase64ToBytes,
  decodeWatchAudioFrame,
  encodeBytesToBase64,
  encodeWatchAudioFrame,
  WATCH_AUDIO_FLAG_DONE,
  WATCH_AUDIO_MAX_PAYLOAD_BYTES,
  WATCH_AUDIO_MAX_SAMPLE_RATE,
  WATCH_AUDIO_FLAG_SILENCE_DTX,
  WATCH_VOICE_PROTOCOL_VERSION,
  type PhoneToWatchEvent,
  type WatchAudioCodec,
} from './protocol';

export type WatchAudioTransportSink = {
  sendEvent(event: PhoneToWatchEvent): Promise<boolean>;
  sendAudioFrame(base64Frame: string): Promise<boolean>;
  isReachable(): boolean;
  getNegotiatedCodec(): WatchAudioCodec;
  getActiveCallId(): string | null;
};

type ActiveWatchAudioSession = {
  sampleRate: number;
  playbackSampleRate: number;
  onChunk: (chunk: MobileRealtimeAudioChunk) => void;
  onError: (error: Error) => void;
  onPlaybackLevel: (event: { itemId: string; level: number; playedMs: number }) => void;
  onPlaybackFinished: (event: { itemId: string; playedMs: number }) => void;
  muted: boolean;
  stopped: boolean;
  chunkIndex: number;
  downlinkSeq: number;
  playbackGeneration: number;
  lastItemId: string | null;
  lastPlayedMs: number;
  pendingInterruptPosition: { itemId: string; playedMs: number } | null;
};

const WATCH_DOWNLINK_ADPCM_SAMPLE_RATE = 16_000;

/**
 * Bridges Apple Watch binary audio frames (over WatchConnectivity) into
 * `MobileVoiceCallController`'s `MobileVoiceCallAudioHandle` interface so Watch
 * voice calls reuse 100% of Cindy's Device-Link / Agent-Net / Desktop
 * `RemoteVoiceCallBridge` pipeline without duplicating transport or call logic.
 */
class WatchVoiceAudioBridge {
  private sink: WatchAudioTransportSink | null = null;
  private active: ActiveWatchAudioSession | null = null;

  bindTransport(sink: WatchAudioTransportSink | null): void {
    this.sink = sink;
    if (!sink && this.active && !this.active.stopped) {
      const session = this.active;
      this.clearSession(session);
      session.onError(new Error('watch_transport_unbound'));
    }
  }

  isSupported(): boolean {
    return Boolean(this.sink && this.sink.isReachable());
  }

  getPlaybackGeneration(): number {
    return this.active?.playbackGeneration ?? 0;
  }

  async start(options: {
    sampleRate: number;
    playbackSampleRate: number;
    canStart?: () => boolean;
    onChunk: (chunk: MobileRealtimeAudioChunk) => void;
    onError: (error: Error) => void;
    onPlaybackLevel: (event: { itemId: string; level: number; playedMs: number }) => void;
    onPlaybackFinished: (event: { itemId: string; playedMs: number }) => void;
  }): Promise<MobileVoiceCallAudioHandle> {
    if (options.canStart && !options.canStart()) {
      throw new Error('call_ended');
    }
    if (!this.sink || !this.sink.isReachable()) {
      throw new Error('watch_unreachable');
    }
    if (this.active) {
      this.clearSession(this.active);
    }

    const session: ActiveWatchAudioSession = {
      sampleRate: options.sampleRate || 16_000,
      playbackSampleRate: options.playbackSampleRate || 24_000,
      onChunk: options.onChunk,
      onError: options.onError,
      onPlaybackLevel: options.onPlaybackLevel,
      onPlaybackFinished: options.onPlaybackFinished,
      muted: false,
      stopped: false,
      chunkIndex: 0,
      downlinkSeq: 0,
      playbackGeneration: 1,
      lastItemId: null,
      lastPlayedMs: 0,
      pendingInterruptPosition: null,
    };
    this.active = session;

    let stream: { itemId: string; sourceRate: number; frames: number; carry?: number } | undefined;
    const handle: MobileVoiceCallAudioHandle = {
      enqueuePlayback: async (itemId, base64Pcm16, sampleRate, done) => {
        if (session.stopped || this.active !== session) return false;
        const sink = this.sink;
        if (!sink || !sink.isReachable()) return false;

        const sourceRate = sampleRate || session.playbackSampleRate;
        const codec = sink.getNegotiatedCodec();
        const outRate = codec === 'ima_adpcm'
          ? WATCH_DOWNLINK_ADPCM_SAMPLE_RATE
          : Math.min(sourceRate, WATCH_AUDIO_MAX_SAMPLE_RATE);
        if (!stream || stream.itemId !== itemId || stream.sourceRate !== sourceRate)
          stream = { itemId, sourceRate, frames: 0 };
        let pcm = decodeBase64ToBytes(base64Pcm16);
        if (stream.carry !== undefined) {
          const aligned = new Uint8Array(pcm.length + 1);
          aligned[0] = stream.carry;
          aligned.set(pcm, 1);
          pcm = aligned;
        }
        stream.carry = pcm.length % 2 ? pcm[pcm.length - 1] : undefined;
        if (stream.carry !== undefined) {
          if (done) {
            stream = undefined;
            throw new RangeError('Incomplete downlink PCM16 sample');
          }
          pcm = pcm.subarray(0, -1);
        }
        const sourceFrames = pcm.length / 2;
        if (sourceRate !== outRate)
          pcm = resamplePcm16Linear(pcm, sourceRate, outRate, stream.frames);
        stream.frames += sourceFrames;
        if (done) stream = undefined;
        if (!pcm.length && !done) return true;

        // A provider chunk can be larger than one WatchConnectivity packet.
        // Each ADPCM packet carries a four-byte header, one initial sample,
        // then two samples per byte.
        const maxPcmBytes = codec === 'pcm16' ? WATCH_AUDIO_MAX_PAYLOAD_BYTES
          : (1 + (WATCH_AUDIO_MAX_PAYLOAD_BYTES - 4) * 2) * 2;
        const sends: Promise<boolean>[] = [];
        for (let offset = 0; offset < pcm.length || offset === 0; offset += maxPcmBytes) {
          const part = pcm.subarray(offset, offset + maxPcmBytes);
          const frameBytes = encodeWatchAudioFrame({
            version: WATCH_VOICE_PROTOCOL_VERSION,
            direction: 'downlink',
            codec,
            flags: done && offset + part.length === pcm.length ? WATCH_AUDIO_FLAG_DONE : 0,
            sampleRate: outRate,
            seq: session.downlinkSeq++,
            generation: session.playbackGeneration,
            timestampMs: Date.now() & 0xffffffff,
            itemId,
            payload: codec === 'ima_adpcm' ? encodeImaAdpcmPacket(part) : part,
          });
          sends.push(sink.sendAudioFrame(encodeBytesToBase64(frameBytes)));
        }
        session.lastItemId = itemId;
        return (await Promise.all(sends)).every(Boolean);
      },

      stopPlayback: async () => {
        if (this.active !== session) {
          return { itemId: null, playedMs: 0 };
        }
        const position = session.pendingInterruptPosition ?? (
          session.lastItemId
            ? { itemId: session.lastItemId, playedMs: session.lastPlayedMs }
            : null
        );
        const fromWatchInterrupt = session.pendingInterruptPosition !== null;
        session.pendingInterruptPosition = null;
        stream = undefined;
        session.playbackGeneration += 1;
        session.lastItemId = null;
        session.lastPlayedMs = 0;

        if (!fromWatchInterrupt && this.sink?.isReachable()) {
          const callId = this.sink.getActiveCallId();
          if (callId) {
            void this.sink
              .sendEvent({
                type: 'stop_playback',
                callId,
                playbackGeneration: session.playbackGeneration,
              })
              .catch(() => undefined);
          }
        }
        return {
          itemId: position?.itemId ?? null,
          playedMs: position?.playedMs ?? 0,
        };
      },

      setCaptureMuted: async (muted) => {
        if (this.active !== session || session.stopped) return;
        session.muted = muted;
      },

      setAllowBackground: async () => undefined,

      playCue: async (kind) => {
        if (this.active !== session || session.stopped) return;
        const callId = this.sink?.getActiveCallId();
        if (callId && this.sink?.isReachable()) {
          void this.sink
            .sendEvent({ type: 'audio_cue', callId, kind })
            .catch(() => undefined);
        }
      },

      stop: async () => {
        this.clearSession(session);
      },
    };

    return handle;
  }

  /** Accepts an uplink binary frame from Apple Watch and feeds PCM16 into MobileVoiceCallController. */
  handleUplinkFrameBase64(base64Frame: string): boolean {
    const session = this.active;
    if (!session || session.stopped || session.muted) return false;
    const bytes = decodeBase64ToBytes(base64Frame);
    const frame = decodeWatchAudioFrame(bytes);
    if (!frame || frame.direction !== 'uplink') return false;
    if ((frame.flags & WATCH_AUDIO_FLAG_SILENCE_DTX) !== 0 || frame.payload.byteLength === 0) {
      return true;
    }

    const decoded =
      frame.codec === 'ima_adpcm'
        ? decodeImaAdpcmPacket(frame.payload)
        : frame.payload;
    if (!decoded || decoded.byteLength < 2) return false;

    const pcmBytes =
      frame.sampleRate !== session.sampleRate
        ? resamplePcm16Linear(decoded, frame.sampleRate, session.sampleRate)
        : decoded;

    const pcmCopy = new Uint8Array(pcmBytes.byteLength);
    pcmCopy.set(pcmBytes);
    const durationMs = Math.round((pcmCopy.byteLength / 2 / session.sampleRate) * 1_000);
    const now = Date.now();
    session.onChunk({
      pcm16: pcmCopy.buffer,
      trace: {
        capturedAt: now,
        convertedAt: now,
        chunkIndex: session.chunkIndex++,
        sampleRate: session.sampleRate,
        durationMs,
      },
      timestampSource: 'delivery',
    });
    return true;
  }

  /** Accepts Watch playback progress / completion telemetry to drive controller speaking state. */
  handlePlaybackProgress(progress: {
    itemId: string;
    playbackGeneration: number;
    playedMs: number;
    level: number;
    finished: boolean;
  }): void {
    const session = this.active;
    if (!session || session.stopped) return;
    if (progress.playbackGeneration < session.playbackGeneration) return;
    session.lastItemId = progress.itemId;
    session.lastPlayedMs = progress.playedMs;
    if (progress.finished) {
      session.onPlaybackFinished({ itemId: progress.itemId, playedMs: progress.playedMs });
    } else {
      session.onPlaybackLevel({
        itemId: progress.itemId,
        level: progress.level,
        playedMs: progress.playedMs,
      });
    }
  }

  /** Records Watch-side barge-in playback position right before calling controller.interrupt(). */
  stageWatchInterruptPosition(
    playbackGeneration: number,
    position?: { itemId: string; playedMs: number },
  ): void {
    const session = this.active;
    if (!session || session.stopped) return;
    if (playbackGeneration > session.playbackGeneration) {
      session.playbackGeneration = playbackGeneration;
    }
    if (position) {
      session.pendingInterruptPosition = position;
      session.lastItemId = position.itemId;
      session.lastPlayedMs = position.playedMs;
    }
  }

  resetForTests(): void {
    if (this.active) {
      this.clearSession(this.active);
    }
    this.sink = null;
  }

  private clearSession(session: ActiveWatchAudioSession): void {
    session.stopped = true;
    if (this.active === session) {
      this.active = null;
    }
  }
}

export const watchVoiceAudioBridge = new WatchVoiceAudioBridge();

export function isWatchVoiceAudioBridgeReady(): boolean {
  return watchVoiceAudioBridge.isSupported();
}

export function startWatchVoiceCallAudio(options: {
  sampleRate: number;
  playbackSampleRate: number;
  canStart?: () => boolean;
  onChunk: (chunk: MobileRealtimeAudioChunk) => void;
  onError: (error: Error) => void;
  onPlaybackLevel: (event: { itemId: string; level: number; playedMs: number }) => void;
  onPlaybackFinished: (event: { itemId: string; playedMs: number }) => void;
}): Promise<MobileVoiceCallAudioHandle> {
  return watchVoiceAudioBridge.start(options);
}
