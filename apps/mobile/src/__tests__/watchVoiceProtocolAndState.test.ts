/**
 * 测试价值
 * - 生产入口与可观察结果：直接调用 Apple Watch 语音协议编解码（`encodeWatchAudioFrame`/`decodeWatchAudioFrame`、
 *   `parseWatchToPhoneCommand`/`parsePhoneToWatchEvent`）、IMA-ADPCM 编解码与重采样、连续 VAD/分片/打断器
 *   （`WatchAudioChunker`）、抖动缓冲（`WatchPlaybackJitterBuffer`）、完整状态机（`WatchVoiceSessionMachine`）
 *   以及 `with-watch-voice.js` 的 `watchAppInfo`，验证双端字节互通、低带宽分片、打断代次隔离、抬腕/落腕、
 *   iPhone 靠近/离开（不伪造独立蜂窝通话）与 watchOS 音频中断恢复。
 * - Bug／规则依据：docs/research/apple-watch-voice-first-version.md 与
 *   docs/dev-rules/protocol-compatibility/mobile-companion-voice-call.md（复用 `device-link:voice:call` 通道，
 *   Watch 侧协议与状态机需具备明确降级边界）。
 * - 现有覆盖缺口：仓库此前无 Apple Watch 实时语音协议、IMA-ADPCM 音频帧、Watch VAD/打断或抬腕/离机状态机覆盖。
 * - 最小失败输入：损坏魔数/越界帧、奇偶样本数 ADPCM 编解码、低能量扬声器回声误打断、落腕后误挂断、
 *   iPhone 离开后伪造开播或超时后未保留字幕、以及旧代次下行音频穿透打断边界。
 * - tier：unit（纯 node 环境逻辑测试，无真机或外部网络依赖）。
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WatchAudioChunker } from '@/watch-voice/audioChunker';
import {
  decodeImaAdpcmPacket,
  encodeImaAdpcmPacket,
  pcm16BytesToSamples,
  resamplePcm16Linear,
  samplesToPcm16Bytes,
} from '@/watch-voice/codec';
import {
  decodeBase64ToBytes,
  decodeWatchAudioFrame,
  encodeBytesToBase64,
  encodeWatchAudioFrame,
  parsePhoneToWatchEvent,
  parseWatchToPhoneCommand,
  WATCH_AUDIO_FLAG_DONE,
  WATCH_AUDIO_FLAG_SILENCE_DTX,
  WATCH_AUDIO_MAGIC_0,
  WATCH_AUDIO_MAGIC_1,
  WATCH_VOICE_PROTOCOL_VERSION,
} from '@/watch-voice/protocol';
import { watchVoiceAudioBridge } from '@/watch-voice/watchAudioHandle';
import { WatchPlaybackJitterBuffer } from '@/watch-voice/simulator';
import { WatchVoiceSessionMachine } from '@/watch-voice/stateMachine';

const require = createRequire(import.meta.url);

function makeSinePcm16(
  sampleCount: number,
  amplitude = 4_000,
  freqHz = 440,
  sampleRate = 16_000,
): Uint8Array {
  const samples = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude);
  }
  return samplesToPcm16Bytes(samples);
}

function makeSilencePcm16(sampleCount: number): Uint8Array {
  return new Uint8Array(sampleCount * 2);
}

// Device-Link delivers the provider's source rate on every chunk, including the empty EOF.
it.each([['pcm16', 48_000], ['ima_adpcm', 16_000]] as const)(
  'delivers a 96 kHz reply and its empty completion frame over %s',
  async (codec, expectedRate) => {
    const jitter = new WatchPlaybackJitterBuffer();
    const flags: number[] = [];
    watchVoiceAudioBridge.bindTransport({
      getNegotiatedCodec: () => codec,
      getActiveCallId: () => 'call',
      isReachable: () => true,
      sendEvent: async () => true,
      sendAudioFrame: async (encoded) => {
        const frame = decodeWatchAudioFrame(decodeBase64ToBytes(encoded))!;
        expect(frame.sampleRate).toBe(expectedRate);
        expect(frame.seq).toBe(flags.length);
        flags.push(frame.flags);
        return jitter.enqueue(frame);
      },
    });
    try {
      const handle = await watchVoiceAudioBridge.start({
        sampleRate: 16_000, playbackSampleRate: 24_000,
        onChunk() {}, onError() {}, onPlaybackLevel() {}, onPlaybackFinished() {},
      });
      const tone = makeSinePcm16(96_000, 4_000, 440, 96_000);
      // Deliberately split some samples across pushes and use non-integral output lengths.
      for (let start = 0; start < tone.length; start += 37_013) {
        const bytes = tone.subarray(start, start + 37_013);
        expect(await handle.enqueuePlayback('reply', encodeBytesToBase64(bytes), 96_000, false)).toBe(true);
      }
      expect(await handle.enqueuePlayback('reply', '', 96_000, true)).toBe(true);
      expect(flags.filter(flag => flag & WATCH_AUDIO_FLAG_DONE)).toHaveLength(1);
      expect(flags.at(-1)).toBe(WATCH_AUDIO_FLAG_DONE);
      let frames = 0;
      let risingCrossings = 0;
      let previous = 0;
      let finished = false;
      for (let next = jitter.pullNext(); next; next = jitter.pullNext()) {
        expect(finished).toBe(false);
        const samples = pcm16BytesToSamples(next.chunk.pcm16);
        for (const sample of samples) {
          if (previous <= 0 && sample > 0) risingCrossings++;
          previous = sample;
        }
        frames += samples.length;
        finished = next.finished;
        if (finished) expect(samples.length).toBe(0);
      }
      expect(finished).toBe(true);
      expect(frames).toBe(expectedRate); // exactly one second
      expect(risingCrossings).toBe(440);

      // A final data-bearing push can span packets. Only its last packet ends playback.
      const nextSeq = flags.length;
      expect(await handle.enqueuePlayback('next', encodeBytesToBase64(tone), 96_000, true)).toBe(true);
      expect(flags.slice(nextSeq, -1)).not.toContain(WATCH_AUDIO_FLAG_DONE);
      expect(flags.at(-1)).toBe(WATCH_AUDIO_FLAG_DONE);
    } finally {
      watchVoiceAudioBridge.resetForTests();
    }
  },
);

// A remote error flush can end the item halfway through its last PCM16 sample.
it.each(['pcm16', 'ima_adpcm'] as const)('finishes truncated Watch audio and isolates the next item over %s', async codec => {
  const received: { item: string; generation: number; done: boolean; samples: number[] }[] = [];
  watchVoiceAudioBridge.bindTransport({
    getNegotiatedCodec: () => codec,
    getActiveCallId: () => 'call',
    isReachable: () => true,
    sendEvent: async () => true,
    sendAudioFrame: async encoded => {
      const frame = decodeWatchAudioFrame(decodeBase64ToBytes(encoded))!;
      const pcm = codec === 'ima_adpcm' ? decodeImaAdpcmPacket(frame.payload)! : frame.payload;
      received.push({
        item: frame.itemId!, generation: frame.generation,
        done: Boolean(frame.flags & WATCH_AUDIO_FLAG_DONE),
        samples: Array.from(pcm16BytesToSamples(pcm)),
      });
      return true;
    },
  });
  try {
    const handle = await watchVoiceAudioBridge.start({
      sampleRate: 16_000, playbackSampleRate: 16_000,
      onChunk() {}, onError() {}, onPlaybackLevel() {}, onPlaybackFinished() {},
    });
    const send = (item: string, bytes: number[], done: boolean) =>
      handle.enqueuePlayback(item, encodeBytesToBase64(Uint8Array.from(bytes)), 16_000, done);

    await send('data-tail', [0x34, 0x12, 0x34], false);
    await send('data-tail', [0x12, 0x34, 0x12, 0xff], true);
    await send('next', [0x78, 0x56, 0xff], true);
    await send('empty-tail', [0xff], false);
    await send('empty-tail', [], true);
    await send('interrupt', [0xff], false);
    await handle.stopPlayback();
    await send('interrupt', [0x78, 0x56], true);
    expect(received).toEqual([
      { item: 'data-tail', generation: 1, done: false, samples: [0x1234] },
      { item: 'data-tail', generation: 1, done: true, samples: [0x1234, 0x1234] },
      { item: 'next', generation: 1, done: true, samples: [0x5678] },
      { item: 'empty-tail', generation: 1, done: true, samples: [] },
      { item: 'interrupt', generation: 2, done: true, samples: [0x5678] },
    ]);
  } finally {
    watchVoiceAudioBridge.resetForTests();
  }
});

describe('Watch voice binary protocol & IMA-ADPCM codec', () => {
  it('round-trips binary audio frames and rejects malformed headers or oversized packets', () => {
    const pcm = makeSinePcm16(160);
    const adpcm = encodeImaAdpcmPacket(pcm);
    const wire = encodeWatchAudioFrame({
      direction: 'downlink',
      codec: 'ima_adpcm',
      flags: WATCH_AUDIO_FLAG_DONE,
      sampleRate: 16_000,
      seq: 42,
      generation: 7,
      timestampMs: 12_345,
      itemId: 'item-resp-1',
      payload: adpcm,
    });
    expect(wire[0]).toBe(WATCH_AUDIO_MAGIC_0);
    expect(wire[1]).toBe(WATCH_AUDIO_MAGIC_1);
    expect(wire[2]).toBe(WATCH_VOICE_PROTOCOL_VERSION);

    const decoded = decodeWatchAudioFrame(wire);
    expect(decoded).toEqual({
      version: WATCH_VOICE_PROTOCOL_VERSION,
      direction: 'downlink',
      codec: 'ima_adpcm',
      flags: WATCH_AUDIO_FLAG_DONE,
      sampleRate: 16_000,
      seq: 42,
      generation: 7,
      timestampMs: 12_345,
      itemId: 'item-resp-1',
      payload: adpcm,
    });

    const badMagic = wire.slice();
    badMagic[0] = 0;
    expect(decodeWatchAudioFrame(badMagic)).toBeNull();
    expect(decodeWatchAudioFrame(wire.subarray(0, 12))).toBeNull();

    // Empty DTX silence frame is valid with 0 payload bytes.
    const dtxWire = encodeWatchAudioFrame({
      direction: 'uplink',
      codec: 'ima_adpcm',
      flags: WATCH_AUDIO_FLAG_SILENCE_DTX,
      sampleRate: 16_000,
      seq: 1,
      generation: 0,
      timestampMs: 2_000,
      itemId: '',
      payload: new Uint8Array(0),
    });
    expect(decodeWatchAudioFrame(dtxWire)?.payload.byteLength).toBe(0);
  });

  it.each([0, 1, 2, 3, 15, 160, 1_280])(
    'encodes/decodes self-contained IMA-ADPCM preserving exact sample count (%i)',
    (count) => {
      const pcm = makeSinePcm16(count, 6_000);
      const packet = encodeImaAdpcmPacket(pcm);
      if (count === 0) {
        expect(packet.byteLength).toBe(0);
        expect(decodeImaAdpcmPacket(packet)?.byteLength).toBe(0);
        return;
      }
      if (count === 1_280) {
        // 80ms @ 16 kHz: 2,560 B PCM16 compresses to 644 B (~4:1) for WatchConnectivity BT.
        expect(packet.byteLength).toBe(644);
      }
      const decoded = decodeImaAdpcmPacket(packet);
      expect(decoded?.byteLength).toBe(count * 2);

      if (count >= 160) {
        // Verify decoded waveform preserves positive correlation & bounded distortion.
        // Self-contained packets start at stepIndex=0 (step=7), so a 10ms (160-sample)
        // cold-start transient has slightly higher slew error (~16 dB), whereas an actual
        // 80ms Watch frame (1,280 samples) comfortably exceeds 20 dB SNR.
        const orig = pcm16BytesToSamples(pcm);
        const rec = pcm16BytesToSamples(decoded!);
        let errSq = 0;
        let sigSq = 0;
        for (let i = 0; i < count; i += 1) {
          const diff = orig[i]! - rec[i]!;
          errSq += diff * diff;
          sigSq += orig[i]! * orig[i]!;
        }
        const snrDb = 10 * Math.log10(sigSq / Math.max(1, errSq));
        expect(snrDb).toBeGreaterThan(count >= 1_280 ? 20 : 15);
      }
    },
  );

  it('matches Swift golden IMA-ADPCM vector and resamples 24 kHz downlink to 16 kHz', () => {
    const goldenSamples = new Int16Array([0, 1000, 2000, -1500, 500]);
    const packet = encodeImaAdpcmPacket(samplesToPcm16Bytes(goldenSamples));
    const goldenPacket = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x77, 0x7f]);
    expect(packet).toEqual(goldenPacket);
    expect(decodeImaAdpcmPacket(goldenPacket)).toEqual(
      samplesToPcm16Bytes(new Int16Array([0, 11, 41, -22, 114])),
    );
    // Reject invalid stepIndex > 88.
    const bad = packet.slice();
    bad[2] = 99;
    expect(decodeImaAdpcmPacket(bad)).toBeNull();

    const pcm24k = makeSinePcm16(2_400, 3_000, 440, 24_000); // 100ms @ 24 kHz
    const pcm16k = resamplePcm16Linear(pcm24k, 24_000, 16_000);
    expect(pcm16k.byteLength).toBe(1_600 * 2); // 100ms @ 16 kHz
  });

  it('validates Watch <-> iPhone control messages strictly', () => {
    expect(
      parseWatchToPhoneCommand({
        type: 'start_call',
        audioMode: 'watch_audio',
        preferredCodec: 'ima_adpcm',
        wristState: 'raised',
      }),
    ).toEqual({
      type: 'start_call',
      audioMode: 'watch_audio',
      preferredCodec: 'ima_adpcm',
      wristState: 'raised',
    });
    expect(parseWatchToPhoneCommand({ type: 'start_call', audioMode: 'invalid' })).toBeNull();
    expect(
      parseWatchToPhoneCommand({
        type: 'interrupt',
        callId: 'c1',
        reason: 'barge_in',
        playbackGeneration: 3,
        position: { itemId: 'item-1', playedMs: 420 },
      }),
    ).toMatchObject({ type: 'interrupt', playbackGeneration: 3, position: { itemId: 'item-1', playedMs: 420 } });

    expect(
      parsePhoneToWatchEvent({
        type: 'snapshot',
        protocolVersion: 1,
        revision: 2,
        phoneAccountReady: true,
        reason: 'ready',
        companions: [{ id: 'cindy', name: 'Cindy', monogram: 'C', hostOnline: true }],
        selectedCompanionId: 'cindy',
        call: null,
        capabilities: { watchAudioSupported: true, standaloneSupported: false, supportedCodecs: ['ima_adpcm'] },
      }),
    ).toMatchObject({ type: 'snapshot', revision: 2, selectedCompanionId: 'cindy' });
    expect(parsePhoneToWatchEvent({ type: 'unknown_event' })).toBeNull();
  });
});

describe('WatchAudioChunker continuous VAD, DTX, and route-aware barge-in', () => {
  it('captures pre-roll on onset, holds 1400ms hangover for server VAD, and emits DTX silence markers', () => {
    const chunker = new WatchAudioChunker({
      sampleRate: 16_000,
      frameMs: 80,
      preRollMs: 240,
      hangoverMs: 1_400,
      attackMs: 120,
      dtxEnabled: true,
      dtxHeartbeatMs: 320,
      route: 'watch_speaker',
    });

    const quiet80ms = makeSilencePcm16(1_280);
    const speech80ms = makeSinePcm16(1_280, 3_000);

    // 4 quiet frames (320ms) emit 1 lightweight DTX marker, not raw silence floods.
    let dtxCount = 0;
    for (let i = 0; i < 4; i += 1) {
      const r = chunker.pushPcm16(quiet80ms);
      dtxCount += r.chunks.filter((c) => c.dtxSilence).length;
    }
    expect(dtxCount).toBe(1);

    // Speech onset after 2 frames (160ms >= 120ms attack) flushes pre-roll ring (3 frames) + active frame.
    const r1 = chunker.pushPcm16(speech80ms);
    expect(r1.speechStarted).toBe(false);
    const r2 = chunker.pushPcm16(speech80ms);
    expect(r2.speechStarted).toBe(true);
    expect(r2.speechActive).toBe(true);
    expect(r2.chunks).toHaveLength(4); // 3 pre-roll + current frame

    // Trailing silence stays in hangover until >= 1400ms so OpenAI server_vad (850ms) commits cleanly.
    let hangoverFrames = 0;
    let ended = false;
    for (let i = 0; i < 20; i += 1) {
      const step = chunker.pushPcm16(quiet80ms);
      hangoverFrames += step.chunks.filter((c) => !c.dtxSilence).length;
      if (step.speechEnded) {
        ended = true;
        break;
      }
    }
    expect(ended).toBe(true);
    expect(hangoverFrames * 80).toBeGreaterThanOrEqual(1_400);
  });

  it('uses stricter barge-in threshold on watch speaker than on Bluetooth headphones', () => {
    const speakerChunker = new WatchAudioChunker({ route: 'watch_speaker', frameMs: 80 });
    const headphoneChunker = new WatchAudioChunker({ route: 'bluetooth_headphones', frameMs: 80 });
    speakerChunker.setAssistantSpeaking(true);
    headphoneChunker.setAssistantSpeaking(true);

    // Moderate ~500 RMS audio (typical speaker echo or soft voice): speaker ignores, headphones trigger.
    const medium = makeSinePcm16(1_280, 750);
    let speakerTriggered = false;
    let headphoneTriggered = false;
    for (let i = 0; i < 4; i += 1) {
      if (speakerChunker.pushPcm16(medium).bargeInTriggered) speakerTriggered = true;
      if (headphoneChunker.pushPcm16(medium).bargeInTriggered) headphoneTriggered = true;
    }
    expect(speakerTriggered).toBe(false);
    expect(headphoneTriggered).toBe(true);

    // Strong direct speech triggers barge-in on watch speaker too.
    const loud = makeSinePcm16(1_280, 3_500);
    let loudTriggered = false;
    for (let i = 0; i < 4; i += 1) {
      if (speakerChunker.pushPcm16(loud).bargeInTriggered) loudTriggered = true;
    }
    expect(loudTriggered).toBe(true);
  });
});

describe('WatchVoiceSessionMachine wrist posture, iPhone proximity, barge-in, and interruptions', () => {
  it('keeps active call alive on wrist lower, arms muted idle pause, and cancels on wrist raise', () => {
    const machine = new WatchVoiceSessionMachine({ phoneProximity: 'nearby_reachable', phoneAccountReady: true });
    machine.dispatch({ type: 'user_start_call', audioMode: 'watch_audio' });
    machine.dispatch({
      type: 'phone_event',
      event: {
        type: 'call_state',
        call: {
          callId: 'call-1',
          phase: 'listening',
          audioMode: 'watch_audio',
          companionId: 'cindy',
          companionName: 'Cindy',
          muted: false,
          level: 0.4,
          playbackGeneration: 1,
          inputGeneration: 0,
          reconnecting: null,
          exitCountdownSeconds: null,
          speakerFiltered: false,
          error: null,
        },
      },
    });
    expect(machine.shouldStreamUplink()).toBe(true);

    // Lowering wrist keeps call active & uplink streaming while disabling high-frequency level updates.
    const lower = machine.dispatch({ type: 'wrist_changed', state: 'lowered' });
    expect(lower.state.phase).toBe('listening');
    expect(lower.state.lowPowerUi).toBe(true);
    expect(lower.state.emitLiveLevels).toBe(false);
    expect(machine.shouldStreamUplink()).toBe(true);
    expect(lower.effects).toContainEqual({
      type: 'send_command',
      command: { type: 'wrist_state', state: 'lowered', callId: 'call-1' },
    });

    // Muting while wrist is lowered arms the 60s safety pause timer.
    const mute = machine.dispatch({ type: 'user_toggle_mute' });
    expect(mute.effects).toContainEqual({
      type: 'schedule_timer',
      id: 'wrist_muted_idle',
      delayMs: 60_000,
    });

    // Raising wrist cancels the muted-idle timer and restores live level metering.
    const raise = machine.dispatch({ type: 'wrist_changed', state: 'raised' });
    expect(raise.state.lowPowerUi).toBe(false);
    expect(raise.state.emitLiveLevels).toBe(true);
    expect(raise.effects).toContainEqual({ type: 'cancel_timer', id: 'wrist_muted_idle' });

    // Lowering again while muted and letting timer expire pauses cleanly and notifies iPhone.
    machine.dispatch({ type: 'wrist_changed', state: 'always_on_dimmed' });
    const expired = machine.dispatch({ type: 'timer_fired', id: 'wrist_muted_idle' });
    expect(expired.state.phase).toBe('paused');
    expect(expired.effects).toContainEqual({ type: 'stop_capture' });
    expect(expired.effects).toContainEqual({
      type: 'send_command',
      command: { type: 'end_call', callId: 'call-1', reason: 'wrist_idle' },
    });
  });

  it('handles iPhone walking away (reconnecting grace -> phone_away pause -> explicit refusal) without faking standalone mode', () => {
    const machine = new WatchVoiceSessionMachine({
      phoneProximity: 'nearby_reachable',
      phoneAccountReady: true,
    });
    machine.dispatch({ type: 'user_start_call', audioMode: 'watch_audio' });
    machine.dispatch({
      type: 'phone_event',
      event: {
        type: 'call_state',
        call: {
          callId: 'call-2',
          phase: 'speaking',
          audioMode: 'watch_audio',
          companionId: 'cindy',
          companionName: 'Cindy',
          muted: false,
          level: 0.6,
          playbackGeneration: 1,
          inputGeneration: 0,
          reconnecting: null,
          exitCountdownSeconds: null,
          speakerFiltered: false,
          error: null,
        },
      },
    });
    machine.dispatch({
      type: 'phone_event',
      event: {
        type: 'transcript',
        callId: 'call-2',
        liveDraft: '',
        items: [{ id: 't1', kind: 'assistant', text: '正在帮你查看任务进展' }],
      },
    });

    // iPhone goes out of range mid-call: enters reconnecting grace window, stops capture/playback.
    const away = machine.dispatch({ type: 'proximity_changed', proximity: 'away_standalone' });
    expect(away.state.phase).toBe('reconnecting');
    expect(away.state.reconnecting?.source).toBe('phone_link');
    expect(away.effects).toContainEqual({
      type: 'schedule_timer',
      id: 'phone_reconnect_grace',
      delayMs: 12_000,
    });
    expect(machine.shouldAcceptDownlinkFrame(1)).toBe(false);

    // Grace window expires while still away: pauses cleanly with phone_away & preserves transcript.
    const expired = machine.dispatch({ type: 'timer_fired', id: 'phone_reconnect_grace' });
    expect(expired.state.phase).toBe('paused');
    expect(expired.state.error).toBe('phone_away');
    expect(expired.state.canResumeWhenPhoneReturns).toBe(true);
    expect(expired.state.transcript).toHaveLength(1);

    // Explicitly starting a call while iPhone is away fails honestly with phone_away.
    const blocked = machine.dispatch({ type: 'user_start_call', audioMode: 'watch_audio' });
    expect(blocked.state.phase).toBe('error');
    expect(blocked.state.error).toBe('phone_away');

    // Walking back near iPhone clears the error and requests fresh roster sync.
    const returned = machine.dispatch({ type: 'proximity_changed', proximity: 'nearby_reachable' });
    expect(returned.state.phase).toBe('idle');
    expect(returned.state.error).toBeNull();
    expect(returned.effects).toContainEqual({
      type: 'send_command',
      command: { type: 'sync_roster' },
    });
  });

  it('recovers smoothly across brief watchOS audio interruptions and orders jitter-buffered downlink audio', () => {
    const machine = new WatchVoiceSessionMachine({
      phoneProximity: 'nearby_reachable',
      phoneAccountReady: true,
    });
    machine.dispatch({ type: 'user_start_call', audioMode: 'watch_audio' });
    machine.dispatch({
      type: 'phone_event',
      event: {
        type: 'call_state',
        call: {
          callId: 'call-3',
          phase: 'listening',
          audioMode: 'watch_audio',
          companionId: 'cindy',
          companionName: 'Cindy',
          muted: false,
          level: 0,
          playbackGeneration: 1,
          inputGeneration: 0,
          reconnecting: null,
          exitCountdownSeconds: null,
          speakerFiltered: false,
          error: null,
        },
      },
    });

    const interrupted = machine.dispatch({ type: 'audio_interrupted_began' });
    expect(interrupted.state.audioInterrupted).toBe(true);
    expect(interrupted.effects).toContainEqual({ type: 'stop_capture' });
    expect(machine.shouldStreamUplink()).toBe(false);

    const resumed = machine.dispatch({ type: 'audio_interrupted_ended', shouldResume: true });
    expect(resumed.state.audioInterrupted).toBe(false);
    expect(resumed.effects).toContainEqual({
      type: 'start_capture',
      sampleRate: 16_000,
      codec: 'ima_adpcm',
      route: 'watch_speaker',
    });
    expect(machine.shouldStreamUplink()).toBe(true);
    expect(machine.shouldAcceptDownlinkFrame(1)).toBe(true);

    // Jitter buffer reorders out-of-order downlink packets and drops older generations.
    const jitter = new WatchPlaybackJitterBuffer({ prebufferMs: 80, maxQueuedMs: 400 });
    const adpcm = encodeImaAdpcmPacket(makeSinePcm16(1_280, 2_500));
    expect(
      jitter.enqueue({
        version: 1,
        direction: 'downlink',
        codec: 'ima_adpcm',
        flags: WATCH_AUDIO_FLAG_DONE,
        sampleRate: 16_000,
        seq: 1,
        generation: 2,
        timestampMs: 180,
        itemId: 'item-1',
        payload: adpcm,
      }),
    ).toBe(true);
    expect(
      jitter.enqueue({
        version: 1,
        direction: 'downlink',
        codec: 'ima_adpcm',
        flags: 0,
        sampleRate: 16_000,
        seq: 0,
        generation: 2,
        timestampMs: 100,
        itemId: 'item-1',
        payload: adpcm,
      }),
    ).toBe(true);
    // Stale generation 1 is rejected.
    expect(
      jitter.enqueue({
        version: 1,
        direction: 'downlink',
        codec: 'ima_adpcm',
        flags: 0,
        sampleRate: 16_000,
        seq: 99,
        generation: 1,
        timestampMs: 200,
        itemId: 'item-old',
        payload: adpcm,
      }),
    ).toBe(false);

    const first = jitter.pullNext();
    expect(first?.chunk.seq).toBe(0);
    expect(first?.playedMs).toBe(80);
    const second = jitter.pullNext();
    expect(second?.chunk.seq).toBe(1);
    expect(second?.finished).toBe(true);
  });

  it('builds valid watchOS Companion App Info.plist via with-watch-voice plugin contract', () => {
    const withWatch = require(resolve(process.cwd(), 'plugins/with-watch-voice.js')) as {
      watchBundleIdOf(config: { ios: { bundleIdentifier: string } }): string;
      watchAppInfo(config: { ios: { bundleIdentifier: string } }): Record<string, unknown>;
    };
    const cfg = { ios: { bundleIdentifier: 'com.xd.cindy' } };
    expect(withWatch.watchBundleIdOf(cfg)).toBe('com.xd.cindy.watchkitapp');
    expect(withWatch.watchAppInfo(cfg)).toMatchObject({
      WKApplication: true,
      WKCompanionAppBundleIdentifier: 'com.xd.cindy',
      WKBackgroundModes: ['audio'],
    });
  });
});
