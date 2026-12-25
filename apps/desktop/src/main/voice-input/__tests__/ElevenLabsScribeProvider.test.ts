import { EventEmitter } from 'node:events';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';

const socketOverride = vi.hoisted(() => ({ create: undefined as (() => object) | undefined }));
vi.mock('ws', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ws')>();
  return {
    ...actual,
    default: new Proxy(actual.default, {
      construct: (target, args) => socketOverride.create?.() ?? Reflect.construct(target, args),
    }),
  };
});

import { resolveVoiceInputProviderKindAlias, voiceInputProviderModel } from '../../../shared/voiceInputAsrProfiles.js';
import {
  buildElevenLabsScribeRealtimeUrl,
  composeScribeTranscript,
  ElevenLabsScribeProvider,
} from '../ElevenLabsScribeProvider.js';

describe('ElevenLabsScribeProvider helpers', () => {
  it('builds the Scribe realtime websocket URL with VAD and language settings', () => {
    const url = new URL(buildElevenLabsScribeRealtimeUrl({
      baseUrl: 'https://api.elevenlabs.io/',
      sourceLanguage: 'zh-CN',
      vadSilenceThresholdSecs: 1.5,
    }));

    expect(url.protocol).toBe('wss:');
    expect(url.pathname).toBe('/v1/speech-to-text/realtime');
    expect(url.searchParams.get('model_id')).toBe('scribe_v2_realtime');
    expect(url.searchParams.get('audio_format')).toBe('pcm_16000');
    expect(url.searchParams.get('commit_strategy')).toBe('vad');
    expect(url.searchParams.get('language_code')).toBe('zho');
    expect(url.searchParams.get('vad_silence_threshold_secs')).toBe('1.50');
    expect(url.searchParams.getAll('keyterms')).toEqual([]);
  });

  it('appends bounded personal dictionary keyterms to the Scribe realtime URL', () => {
    const url = new URL(buildElevenLabsScribeRealtimeUrl({
      baseUrl: 'https://api.elevenlabs.io/',
      sourceLanguage: 'auto',
      recognitionHints: {
        hotwords: ['PostgreSQL', 'LiteLLM'],
        recentContext: ['不应该把长句历史塞进 keyterms'],
      },
    }));

    expect(url.searchParams.getAll('keyterms')).toEqual(['PostgreSQL', 'LiteLLM']);
  });

  it.each([
    ['scribe', 'scribe_v2_realtime'],
    ['scribe_v3_live', 'scribe_v3_live'],
  ])('sends the selected %s model on the realtime socket', async (selection, expectedModel) => {
    const kind = resolveVoiceInputProviderKindAlias(selection);
    if (!kind) throw new Error(`Unknown ASR provider: ${selection}`);

    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    let requestUrl: string | undefined;
    server.on('connection', (socket, request) => {
      requestUrl = request.url;
      socket.send(JSON.stringify({ message_type: 'session_started' }));
    });

    let provider: ElevenLabsScribeProvider | undefined;
    try {
      await waitFor(() => server.address() !== null);
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected local test server address.');
      const baseUrl = `http://127.0.0.1:${address.port}`;
      provider = new ElevenLabsScribeProvider({ baseUrl, apiKey: 'test-key', model: voiceInputProviderModel(kind) });
      await provider.start();
      const url = new URL(requestUrl!, baseUrl);
      expect(url.pathname).toBe('/v1/speech-to-text/realtime');
      expect(url.searchParams.get('model_id')).toBe(expectedModel);
    } finally {
      await provider?.stop();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('composes committed text and mutable partial snapshots into one draft', () => {
    expect(composeScribeTranscript(['你好，'], '世界')).toBe('你好，世界');
    expect(composeScribeTranscript(['Hello,'], 'world.')).toBe('Hello, world.');
  });

  it('recovers by replaying uncommitted audio and preserving the current partial prefix', async () => {
    const server = new WebSocketServer({ port: 0 });
    const sockets: WebSocket[] = [];
    const messageCounts: number[] = [];
    let provider: ElevenLabsScribeProvider | undefined;
    server.on('connection', (socket) => {
      const index = sockets.length;
      sockets.push(socket);
      messageCounts[index] = 0;
      socket.send(JSON.stringify({ message_type: 'session_started' }));
      socket.on('message', () => {
        messageCounts[index] += 1;
      });
    });

    try {
      await waitFor(() => server.address() !== null);
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected local test server address.');

      const events: Array<{ type: string; text?: string }> = [];
      provider = new ElevenLabsScribeProvider({
        proxyApiKey: 'test-key',
        baseUrl: `http://127.0.0.1:${address.port}`,
        sourceLanguage: 'zh-CN',
      });
      provider.onEvent((event) => events.push(event));

      await provider.start();
      await waitFor(() => sockets.length === 1);
      provider.appendAudio(makePcmChunk(), makeTrace(0));
      await waitFor(() => (messageCounts[0] ?? 0) >= 1);
      sockets[0].send(JSON.stringify({ message_type: 'partial_transcript', text: '你好，今天' }));
      await waitFor(() => events.some((event) => event.text === '你好，今天'));

      provider.appendAudio(makePcmChunk(), makeTrace(1));
      sockets[0].close(1011, 'WebSocket passthrough error');
      await waitFor(() => events.some((event) => event.type === 'disconnected'));

      const recoverPromise = provider.recover();
      provider.appendAudio(makePcmChunk(), makeTrace(2));
      await recoverPromise;
      await waitFor(() => sockets.length === 2);
      await waitFor(() => (messageCounts[1] ?? 0) >= 2);
      sockets[1].send(JSON.stringify({ message_type: 'partial_transcript', text: '今天小镇周会' }));

      await waitFor(() => events.some((event) => event.text === '你好，今天小镇周会'));
    } finally {
      await provider?.stop();
      for (const socket of sockets) {
        socket.terminate();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('does not reopen a socket after stop while recovery is connecting', async () => {
    const server = new WebSocketServer({
      port: 0,
      verifyClient(_info, done) {
        setTimeout(() => done(true), 80);
      },
    });
    const sockets: WebSocket[] = [];
    let provider: ElevenLabsScribeProvider | undefined;
    server.on('connection', (socket) => {
      sockets.push(socket);
      socket.send(JSON.stringify({ message_type: 'session_started' }));
    });

    try {
      await waitFor(() => server.address() !== null);
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected local test server address.');

      const events: Array<{ type: string }> = [];
      provider = new ElevenLabsScribeProvider({
        proxyApiKey: 'test-key',
        baseUrl: `http://127.0.0.1:${address.port}`,
        sourceLanguage: 'zh-CN',
      });
      provider.onEvent((event) => events.push(event));

      await provider.start();
      await waitFor(() => sockets.length === 1);
      provider.appendAudio(makePcmChunk(), makeTrace(0));
      sockets[0].close(1011, 'WebSocket passthrough error');
      await waitFor(() => events.some((event) => event.type === 'disconnected'));

      const recoverPromise = provider.recover().catch(() => undefined);
      await sleep(10);
      await provider.stop();
      await recoverPromise;
      await sleep(120);

      const connectedAfterStop = events.slice(1).some((event) => event.type === 'connected');
      expect(connectedAfterStop).toBe(false);
      expect(sockets.every((socket) => socket.readyState === 2 || socket.readyState === 3)).toBe(true);
    } finally {
      await provider?.stop();
      for (const socket of sockets) {
        socket.terminate();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('fails startup with a clear timeout when the websocket handshake stalls', async () => {
    const server = new WebSocketServer({
      port: 0,
      verifyClient(_info, done) {
        setTimeout(() => done(true), 100);
      },
    });
    let provider: ElevenLabsScribeProvider | undefined;

    try {
      await waitFor(() => server.address() !== null);
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected local test server address.');

      provider = new ElevenLabsScribeProvider({
        proxyApiKey: 'test-key',
        baseUrl: `http://127.0.0.1:${address.port}`,
        sourceLanguage: 'zh-CN',
        connectTimeoutMs: 25,
      });
      provider.onEvent(() => {});

      await expect(provider.start()).rejects.toThrow('ElevenLabs Scribe connection timed out after 25ms');
    } finally {
      await provider?.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('fails startup with a clear handshake error when upstream rejects the websocket upgrade', async () => {
    const server = new WebSocketServer({
      port: 0,
      verifyClient(_info, done) {
        done(false, 403, 'Forbidden');
      },
    });
    let provider: ElevenLabsScribeProvider | undefined;

    try {
      await waitFor(() => server.address() !== null);
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected local test server address.');

      provider = new ElevenLabsScribeProvider({
        proxyApiKey: 'test-key',
        baseUrl: `http://127.0.0.1:${address.port}`,
        sourceLanguage: 'zh-CN',
        connectTimeoutMs: 2_000,
      });
      provider.onEvent(() => {});

      await expect(provider.start()).rejects.toThrow('ElevenLabs Scribe handshake failed: HTTP 403 Forbidden');
    } finally {
      await provider?.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('waits for application authentication and rejects an auth error after the websocket opens', async () => {
    const server = new WebSocketServer({ port: 0 });
    let provider: ElevenLabsScribeProvider | undefined;
    server.on('connection', (socket) => {
      socket.send(JSON.stringify({ message_type: 'auth_error', error: 'Invalid API key' }));
    });

    try {
      await waitFor(() => server.address() !== null);
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected local test server address.');

      const events: Array<{ type: string }> = [];
      provider = new ElevenLabsScribeProvider({
        proxyApiKey: 'invalid-key',
        baseUrl: `http://127.0.0.1:${address.port}`,
        connectTimeoutMs: 2_000,
      });
      provider.onEvent((event) => events.push(event));

      await expect(provider.start()).rejects.toThrow('Invalid API key');
      expect(events.some((event) => event.type === 'connected')).toBe(false);
      expect(events.some((event) => event.type === 'error')).toBe(true);
    } finally {
      await provider?.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('ElevenLabsScribeProvider audio ordering', () => {
  afterEach(() => {
    socketOverride.create = undefined;
  });

  it('replays buffered audio before audio that arrives while the replay is still sending', async () => {
    const { provider, connect, append } = createControlledProvider();
    const first = await connect(provider.start());
    append(1);
    append(2);
    first.disconnect();
    append(3);

    const recovery = provider.recover();
    append(4);
    const second = await connect(undefined, { holdSends: true });
    await second.firstSend;
    append(5);
    append(6);
    second.releaseSends();
    await recovery;
    await provider.flushAudio();

    const audio = second.sent.filter((message) => message.sequence !== 0);
    const padding = second.sent.slice(audio.length);
    expect(second.sent.slice(0, audio.length)).toEqual(
      [1, 2, 3, 4, 5, 6].map((sequence) => ({ sequence, commit: false })),
    );
    expect(padding.length).toBeGreaterThan(0);
    expect(padding.map((message) => message.commit)).toEqual(padding.map((_, index) => index === padding.length - 1));
    await provider.stop();
  });

  it('sends audio appended from the reconnect event once and after the buffered audio', async () => {
    const { provider, connect, append } = createControlledProvider();
    const first = await connect(provider.start());
    append(1);
    append(2);
    first.disconnect();
    provider.onEvent((event) => {
      if (event.type === 'connected') append(3);
    });

    const recovery = provider.recover();
    const second = await connect(recovery);

    expect(second.sent.map((message) => message.sequence)).toEqual([1, 2, 3]);
    await provider.stop();
  });

  it('keeps the whole buffer for the next recovery when the socket drops during replay', async () => {
    const { provider, events, connect, append } = createControlledProvider();
    const first = await connect(provider.start());
    append(1);
    append(2);
    append(3);
    first.disconnect();

    const interrupted = provider.recover();
    const second = await connect(undefined, { holdSends: true });
    await second.firstSend;
    second.disconnect();
    append(4);
    second.releaseSends();
    await interrupted;
    const third = await connect(provider.recover());

    expect(second.sent.map((message) => message.sequence)).toEqual([1]);
    expect(third.sent.map((message) => message.sequence)).toEqual([1, 2, 3, 4]);
    expect(events).not.toContain('error');
    await provider.stop();
  });

  it('drains queued replay audio in order when stopped during recovery', async () => {
    const { provider, events, connect, append } = createControlledProvider();
    const first = await connect(provider.start());
    append(1);
    append(2);
    append(3);
    first.disconnect();

    const recovery = provider.recover();
    const second = await connect(undefined, { holdSends: true });
    await second.firstSend;
    const stopping = provider.stop();
    second.releaseSends();
    await Promise.all([recovery, stopping]);

    expect(second.sent.map((message) => message.sequence)).toEqual([1, 2, 3]);
    expect(second.readyState).toBe(3);
    expect(events).not.toContain('error');
  });

  it('sends live audio once in capture order on a healthy socket', async () => {
    const { provider, connect, append } = createControlledProvider();
    const socket = await connect(provider.start(), { holdSends: true });
    append(1);
    append(2);
    append(3);
    await socket.firstSend;
    expect(socket.sent).toEqual([{ sequence: 1, commit: false }]);
    socket.releaseSends();
    await provider.flushAudio();

    expect(socket.sent.slice(0, 3).map((message) => message.sequence)).toEqual([1, 2, 3]);
    expect(socket.sent.slice(3).every((message) => message.sequence === 0)).toBe(true);
    expect(socket.sent.filter((message) => message.commit)).toEqual([socket.sent.at(-1)]);
    await provider.stop();
  });
});

class ControlledSocket extends EventEmitter {
  readyState = 1;
  holdSends = false;
  readonly sent: Array<{ sequence: number; commit: boolean }> = [];
  readonly firstSend: Promise<void>;
  private resolveFirstSend: () => void = () => {};
  private readonly heldSends: Array<() => void> = [];

  constructor() {
    super();
    this.firstSend = new Promise((resolve) => {
      this.resolveFirstSend = resolve;
    });
  }

  send(raw: string, done: (error?: Error) => void): void {
    if (this.readyState !== 1) {
      done(new Error('WebSocket is not open'));
      return;
    }
    const message = JSON.parse(raw) as { audio_base_64: string; commit: boolean };
    this.sent.push({
      sequence: Buffer.from(message.audio_base_64, 'base64').readInt16LE(0),
      commit: message.commit,
    });
    this.resolveFirstSend();
    if (this.holdSends) this.heldSends.push(() => done());
    else done();
  }

  releaseSends(): void {
    this.holdSends = false;
    this.heldSends.splice(0).forEach((done) => done());
  }

  disconnect(): void {
    this.readyState = 3;
    this.emit('close');
  }

  close(): void {
    this.readyState = 3;
  }

  terminate(): void {
    this.readyState = 3;
  }
}

function createControlledProvider() {
  const created: ControlledSocket[] = [];
  const waiting: Array<(socket: ControlledSocket) => void> = [];
  socketOverride.create = () => {
    const socket = new ControlledSocket();
    const resolve = waiting.shift();
    if (resolve) resolve(socket);
    else created.push(socket);
    return socket;
  };
  const provider = new ElevenLabsScribeProvider({ apiKey: 'test-key', baseUrl: 'http://127.0.0.1' });
  const events: string[] = [];
  provider.onEvent((event) => events.push(event.type));

  const connect = async (ready?: Promise<void>, options: { holdSends?: boolean } = {}): Promise<ControlledSocket> => {
    const socket = created.shift() ?? await new Promise<ControlledSocket>((resolve) => waiting.push(resolve));
    socket.holdSends = options.holdSends ?? false;
    socket.emit('message', JSON.stringify({ message_type: 'session_started' }));
    await ready;
    return socket;
  };
  const append = (sequence: number): void => {
    provider.appendAudio(makePcmChunk(sequence), makeTrace(sequence));
  };
  return { provider, events, connect, append };
}

function makePcmChunk(sample = 256): ArrayBuffer {
  const buffer = new ArrayBuffer(320);
  new Int16Array(buffer).fill(sample);
  return buffer;
}

function makeTrace(chunkIndex: number) {
  return {
    capturedAt: Date.now(),
    convertedAt: Date.now(),
    chunkIndex,
    sampleRate: 16_000,
    durationMs: 10,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('Timed out waiting for test condition.');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
