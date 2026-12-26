import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VoiceInputController,
  VoiceTimelineLogger,
  type AsrEvent,
  type VoiceTimelineEvent,
} from '@cindy/voice-input-core';

type ConnectionOutcome = 'accept' | 'rate-limited' | 'open-without-ack';
type FakeSocket = { readyState: number; audio: Buffer[] };

const transport = vi.hoisted(() => ({
  outcomes: [] as ConnectionOutcome[],
  sockets: [] as FakeSocket[],
}));

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  class FakeWebSocket extends EventEmitter {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readyState = FakeWebSocket.CONNECTING;
    readonly audio: Buffer[] = [];
    private readonly outcome: ConnectionOutcome;

    constructor() {
      super();
      const outcome = transport.outcomes.shift();
      if (!outcome) throw new Error('Unexpected WebSocket connection.');
      this.outcome = outcome;
      transport.sockets.push(this);
      queueMicrotask(() => {
        if (outcome === 'rate-limited') {
          this.emit('unexpected-response', {}, {
            statusCode: 429,
            statusMessage: 'Too Many Requests',
            headers: {},
            resume: () => undefined,
          });
          return;
        }
        this.readyState = FakeWebSocket.OPEN;
        this.emit('open');
      });
    }

    send(data: Buffer): void {
      const messageType = data[1] >> 4;
      if (messageType === 0x2) {
        this.audio.push(data);
        return;
      }
      if (this.outcome !== 'accept') return;
      queueMicrotask(() => {
        this.emit('message', Buffer.from([0x11, 0xb0, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00]));
      });
    }

    ping(): void {}

    close(): void {
      if (this.readyState >= FakeWebSocket.CLOSING) return;
      this.readyState = FakeWebSocket.CLOSING;
      queueMicrotask(() => {
        this.readyState = FakeWebSocket.CLOSED;
        this.emit('close', 1000, Buffer.alloc(0));
      });
    }

    terminate(): void {
      const connecting = this.readyState === FakeWebSocket.CONNECTING;
      this.close();
      if (connecting) {
        queueMicrotask(() => {
          this.emit('error', new Error('WebSocket was closed before the connection was established'));
        });
      }
    }
  }
  return { default: FakeWebSocket };
});
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({
  createOutboundHttpAgent: async () => undefined,
}));

import { VolcengineSaucAsrProvider } from '../VolcengineSaucAsrProvider.js';
import { getVoiceInputRateLimitMessage } from '../voiceInputStartError.js';
import { VOICE_INPUT_RATE_LIMITED_MESSAGE } from '../../../shared/voiceInputErrors.js';

const CLOSED = 3;
const RATE_LIMITED = { code: 'RATE_LIMITED', statusCode: 429 };

describe('VolcengineSaucAsrProvider rate-limited rotation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    transport.outcomes.length = 0;
    transport.sockets.length = 0;
  });

  afterEach(() => vi.useRealTimers());

  it('keeps reporting failure until a reconnect succeeds, then replays the audio captured meanwhile', async () => {
    transport.outcomes.push('accept', 'rate-limited', 'rate-limited', 'rate-limited', 'accept');
    const { provider, events } = createProvider();
    await provider.start();
    provider.appendAudio(pcmChunk(1), trace());

    await expect(provider.rotateSession()).rejects.toMatchObject(RATE_LIMITED);
    expect(events).toEqual(['connected', 'disconnected']);
    provider.appendAudio(pcmChunk(2), trace());

    await expect(provider.recover()).rejects.toMatchObject(RATE_LIMITED);
    expect(events).toEqual(['connected', 'disconnected']);
    expect(transport.sockets.map((socket) => socket.readyState)).toEqual([CLOSED, CLOSED, CLOSED, CLOSED]);
    expect(vi.getTimerCount()).toBe(0);
    provider.appendAudio(pcmChunk(3), trace());

    await provider.recover();
    provider.appendAudio(pcmChunk(4), trace());
    expect(events).toEqual(['connected', 'disconnected', 'connected']);
    expect(sentSamples(4)).toEqual([1, 2, 3, 4]);

    await provider.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('continues without a disconnect when the reconnect after a rate-limited standby succeeds', async () => {
    transport.outcomes.push('accept', 'rate-limited', 'accept');
    const { provider, events } = createProvider();
    await provider.start();
    provider.appendAudio(pcmChunk(1), trace());

    await provider.rotateSession();
    provider.appendAudio(pcmChunk(2), trace());

    expect(events).toEqual(['connected', 'connected']);
    expect(transport.sockets[0].readyState).toBe(CLOSED);
    expect(sentSamples(2)).toEqual([1, 2]);
    await provider.stop();
  });

  it('releases the socket and timers when the reconnect opens but never becomes ready', async () => {
    transport.outcomes.push('accept', 'rate-limited', 'open-without-ack');
    const { provider, events } = createProvider();
    await provider.start();

    const rotation = expect(provider.rotateSession()).rejects.toThrow('timed out after 1000ms');
    await vi.advanceTimersByTimeAsync(1_000);
    await rotation;

    expect(events).toEqual(['connected', 'disconnected']);
    expect(transport.sockets[2].readyState).toBe(CLOSED);
    expect(vi.getTimerCount()).toBe(0);
    await provider.stop();
  });

  it.each([
    { retry: 'rate-limited', result: 'asr_recovery_failed', state: 'error', errors: [VOICE_INPUT_RATE_LIMITED_MESSAGE] },
    { retry: 'accept', result: 'asr_recovery_succeeded', state: 'listening', errors: [] },
  ] as const)('lets the dictation controller see $result when its retry is $retry', async ({ retry, result, state, errors }) => {
    transport.outcomes.push('accept', 'rate-limited', 'rate-limited', retry);
    const { provider } = createProvider();
    const timeline: VoiceTimelineEvent[] = [];
    const reportedErrors: string[] = [];
    const controller = new VoiceInputController({
      asr: provider,
      logger: new VoiceTimelineLogger((event) => timeline.push(event)),
      sessionRotation: { softRotateAfterMs: 1_000, hardRotateAfterMs: 2_000, pauseQuietMs: 0 },
      recoveryErrorMessage: getVoiceInputRateLimitMessage,
      callbacks: {
        onDraftChanged: () => {},
        onSubmitted: () => undefined,
        onError: (message) => reportedErrors.push(message),
      },
    });
    await controller.start();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(transport.sockets).toHaveLength(4);
    expect(timeline.map((event) => event.type).filter((type) => /^asr_recovery_(succeeded|failed)$/.test(type)))
      .toEqual([result]);
    expect(controller.currentState).toBe(state);
    expect(reportedErrors).toEqual(errors);
    await provider.stop();
  });
});

function createProvider() {
  const provider = new VolcengineSaucAsrProvider({
    connectionProvider: async () => ({
      websocketUrl: 'ws://voice.test/asr',
      authorizationToken: 'test-ticket',
    }),
    resourceId: 'volc.test',
    connectTimeoutMs: 1_000,
  });
  const events: AsrEvent['type'][] = [];
  provider.onEvent((event) => events.push(event.type));
  return { provider, events };
}

function pcmChunk(sample: number): ArrayBuffer {
  return new Int16Array(160).fill(sample).buffer;
}

function sentSamples(socketIndex: number): number[] {
  return transport.sockets[socketIndex].audio.map((packet) => gunzipSync(packet.subarray(12)).readInt16LE(0));
}

function trace() {
  return { capturedAt: Date.now(), convertedAt: Date.now(), chunkIndex: 0, sampleRate: 16_000, durationMs: 10 };
}
