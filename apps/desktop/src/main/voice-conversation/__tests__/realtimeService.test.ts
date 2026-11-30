import { afterEach, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { VoiceConversationService } from '../service.js';
import { hasVoiceConversationLease } from '../lease.js';
import type { CompanionCallDialogue } from '../dialogue.js';

vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({
  createOutboundHttpAgent: async () => undefined,
}));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture(protocol: 'qwen-audio-realtime' | 'openai-realtime' | 'glm-realtime' = 'qwen-audio-realtime') {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  const received: any[] = [];
  let peer!: WebSocket;
  const dialogue = {
    start: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    nativeContext: () => 'companion',
    beginNativeTurn: vi.fn(),
    nativeTurn: vi.fn(() => true),
    nativeHandoff: vi.fn(async () => true),
    nativeInterrupt: vi.fn(),
  };
  server.on('connection', (socket) => {
    peer = socket;
    socket.on('message', (bytes) => {
      const e = JSON.parse(bytes.toString());
      received.push(e);
      if (e.type === 'session.update') socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
    });
  });
  const deps = {
    owner: vi.fn(() => 'owner-a'),
    hasDictation: () => false,
    assertCompanion: vi.fn(async () => {}),
    models: () => [],
    createDialogue: () => dialogue as unknown as CompanionCallDialogue,
    // The resolved route must override a forged/stale renderer protocol.
    realtimeConnection: () => ({
      protocol,
      url: `ws://127.0.0.1:${address.port}`,
      headers: {},
    }),
    createProvider: vi.fn(async (): Promise<never> => {
      throw new Error('ASR must not start');
    }),
    connection: vi.fn((): never => {
      throw new Error('TTS must not start');
    }),
    fetch: vi.fn(),
    emit: vi.fn(),
  };
  const service = new VoiceConversationService(deps);
  cleanups.push(async () => {
    service.stopPreview(1);
    await service.end(1);
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const selection = {
    mode: 'realtime' as const,
    providerId: 'byok',
    agent: 'codex' as const,
    modelId: protocol === 'glm-realtime' ? 'glm-realtime-flash' : 'qwen-audio-3.0-realtime-plus',
    protocol: 'openai-realtime' as const,
    voice: protocol === 'glm-realtime' ? 'tongtong' : 'longanqian',
    botId: 'buddy',
    sessionId: 'canonical',
    callId: 'native-service',
  };
  return {
    service,
    deps,
    dialogue,
    selection,
    received,
    server,
    send: (e: object) => peer.send(JSON.stringify(e)),
  };
}

it('uses the native production call entrance with exact ownership, mute generations and lease cleanup', async () => {
  const f = await fixture();
  await f.service.start(1, f.selection);
  expect(f.deps.assertCompanion).toHaveBeenCalledWith('buddy', 'canonical');
  expect(f.received[0].session.input_audio_format).toBe('pcm');
  expect(f.deps.connection).not.toHaveBeenCalled();
  expect(f.deps.createProvider).not.toHaveBeenCalled();
  expect(hasVoiceConversationLease()).toBe(true);
  await expect(f.service.start(2, { ...f.selection, callId: 'second' })).rejects.toThrow('busy');
  expect(() => f.service.audio(2, f.selection.callId, new ArrayBuffer(640))).toThrow('call_ended');
  const muted = await f.service.setInputMuted(1, f.selection.callId, true);
  const unmuted = await f.service.setInputMuted(1, f.selection.callId, false);
  f.service.audio(1, f.selection.callId, new ArrayBuffer(640), undefined, muted.inputGeneration);
  f.service.audio(1, f.selection.callId, new ArrayBuffer(640), undefined, unmuted.inputGeneration);
  await vi.waitFor(() =>
    expect(f.received.filter((e) => e.type === 'input_audio_buffer.append')).toHaveLength(1),
  );
  f.deps.owner.mockReturnValue('owner-b');
  expect(() => f.service.audio(1, f.selection.callId, new ArrayBuffer(640))).toThrow('call_ended');
  await vi.waitFor(() => expect(hasVoiceConversationLease()).toBe(false));
  expect(f.dialogue.end).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(f.server.clients.size).toBe(0));
});

it('rejects a noncanonical companion before opening a socket or retaining the lease', async () => {
  const f = await fixture();
  f.deps.assertCompanion.mockRejectedValue(new Error('not_canonical'));
  await expect(f.service.start(1, f.selection)).rejects.toThrow('not_canonical');
  expect(f.received).toEqual([]);
  expect(f.server.clients.size).toBe(0);
  expect(hasVoiceConversationLease()).toBe(false);
});


it.each(['qwen-audio-realtime', 'openai-realtime', 'glm-realtime'] as const)(
  'auditions over %s with a single text turn, no microphone or task, and streamed PCM',
  async (protocol) => {
    const f = await fixture(protocol);
    const preview = { ...f.selection, previewId: 'sample', text: 'Hello' };
    const started = f.service.startPreview(1, preview);
    await vi.waitFor(() => expect(f.received.map(e => e.type)).toEqual([
      'session.update', 'conversation.item.create', 'response.create',
    ]));
    const session = f.received[0].session;
    expect(session.voice ?? session.audio.output.voice).toBe(preview.voice);
    expect(session.tools).toBeUndefined();
    if (protocol === 'glm-realtime') {
      expect(session.model).toBe(preview.modelId);
      expect(session.instructions).toBeUndefined();
      expect(session.turn_detection.type).toBe('client_vad');
    }
    expect(f.received[1].item.content[0]).toMatchObject({type: 'input_text', text: expect.stringContaining('Hello')});
    const delta = protocol === 'openai-realtime' ? 'response.output_audio.delta' : 'response.audio.delta';
    f.send({ type: delta, delta: 'AQI=' });
    await expect(started).resolves.toEqual({sampleRate: 24000});
    await expect(f.service.readPreview(2, 'sample')).rejects.toThrow();
    expect(new Uint8Array((await f.service.readPreview(1, 'sample')).pcm)).toEqual(Uint8Array.of(1, 2));
    f.send({ type: 'response.done', response: { status: 'completed' } });
    await expect(f.service.readPreview(1, 'sample')).resolves.toMatchObject({done: true});
    f.service.stopPreview(1, 'sample');
    expect(hasVoiceConversationLease()).toBe(false);
    expect(f.dialogue.start).not.toHaveBeenCalled();
    expect(f.deps.createProvider).not.toHaveBeenCalled();
    expect(f.deps.connection).not.toHaveBeenCalled();
  },
);

it('cancels a realtime audition before audio and releases the socket and voice lease', async () => {
  const f = await fixture();
  const started = f.service.startPreview(1, { ...f.selection, previewId: 'first', text: 'Hello' });
  const rejected = expect(started).rejects.toThrow();
  await vi.waitFor(() => expect(f.received.at(-1)?.type).toBe('response.create'));
  f.service.stopPreview(1, 'first');
  await rejected;
  await vi.waitFor(() => expect(f.server.clients.size).toBe(0));
  expect(hasVoiceConversationLease()).toBe(false);
});

it('runs native call and preview for an agentless Cindy AI Gateway realtime selection', async () => {
  const f = await fixture('openai-realtime');
  const gatewaySelection = {
    mode: 'realtime' as const,
    providerId: 'xd',
    modelId: 'cindy/realtime',
    protocol: 'openai-realtime' as const,
    voice: 'marin',
    botId: 'buddy',
    sessionId: 'canonical',
  };
  const preview = f.service.startPreview(1, { ...gatewaySelection, previewId: 'gw-sample', text: 'Hi' });
  await vi.waitFor(() => expect(f.received.map(e => e.type)).toEqual([
    'session.update', 'conversation.item.create', 'response.create',
  ]));
  f.send({ type: 'response.output_audio.delta', delta: 'AQI=' });
  await expect(preview).resolves.toEqual({ sampleRate: 24000 });
  f.service.stopPreview(1, 'gw-sample');
  expect(hasVoiceConversationLease()).toBe(false);

  await f.service.start(1, { ...gatewaySelection, callId: 'gw-call' });
  expect(hasVoiceConversationLease()).toBe(true);
  const sessionUpdates = f.received.filter((e) => e.type === 'session.update');
  expect(sessionUpdates).toHaveLength(2);
  expect(sessionUpdates[0].session.audio.input).toEqual({ turn_detection: null });
  expect(sessionUpdates[1].session.audio.input.transcription).toBeUndefined();
  await f.service.end(1, 'gw-call');
  expect(hasVoiceConversationLease()).toBe(false);
});

it('auto-reconnects a dropped realtime call in place with call context, muted state, and pending task results', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  const received: any[] = [];
  const peers: WebSocket[] = [];
  let nativeResultCb: ((taskId: string, text: string) => void) | undefined;
  let dropNextConnection = false;
  let holdNextSessionUpdate: (() => void) | undefined;
  let releaseNextSessionUpdate: (() => void) | undefined;
  server.on('connection', (socket) => {
    peers.push(socket);
    if (dropNextConnection) {
      dropNextConnection = false;
      socket.terminate();
      return;
    }
    socket.on('message', (bytes) => {
      const e = JSON.parse(bytes.toString());
      received.push(e);
      if (e.type === 'session.update') {
        if (holdNextSessionUpdate) {
          const notify = holdNextSessionUpdate;
          holdNextSessionUpdate = undefined;
          releaseNextSessionUpdate = () =>
            socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
          notify();
        } else {
          socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
        }
      }
    });
  });

  const dialogue = {
    start: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    nativeContext: () => ({ companionName: 'Cindy', locale: 'zh-CN', identity: '你是 Cindy' }),
    nativeReconnectContext: vi.fn(() => ({
      companionName: 'Cindy',
      locale: 'zh-CN',
      identity: '你是 Cindy',
      callResumeTurns: [
        { role: 'user', content: '查一下这周的 PR' },
        { role: 'assistant', content: '好，我让后台去查一下。' },
      ],
    })),
    beginNativeTurn: vi.fn(),
    nativeTurn: vi.fn(() => true),
    nativeHandoff: vi.fn(async () => true),
    nativeInterrupt: vi.fn(),
  };
  const emit = vi.fn();
  const service = new VoiceConversationService({
    owner: () => 'owner-a',
    hasDictation: () => false,
    assertCompanion: async () => {},
    models: () => [],
    createDialogue: (_sel, _emitRecord, onResult) => {
      nativeResultCb = onResult;
      return dialogue as unknown as CompanionCallDialogue;
    },
    realtimeConnection: () => ({
      protocol: 'openai-realtime',
      url: `ws://127.0.0.1:${address.port}`,
      headers: {},
    }),
    realtimeReconnectDelaysMs: [15, 15, 15],
    createProvider: vi.fn(async (): Promise<never> => {
      throw new Error('ASR must not start');
    }),
    connection: vi.fn((): never => {
      throw new Error('TTS must not start');
    }),
    fetch: vi.fn(),
    emit,
  });
  cleanups.push(async () => {
    await service.end(1);
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const selection = {
    mode: 'realtime' as const,
    providerId: 'xd',
    modelId: 'cindy/realtime',
    protocol: 'openai-realtime' as const,
    voice: 'marin',
    botId: 'buddy',
    sessionId: 'canonical',
    callId: 'reconnect-call',
  };
  await service.start(1, selection);
  await service.setInputMuted(1, 'reconnect-call', true);

  // Force attempt 1 to fail dial and pause attempt 2 right before session.updated
  // so we deterministically exercise the mid-reconnect window.
  dropNextConnection = true;
  const attempt2Dialed = new Promise<void>((resolve) => {
    holdNextSessionUpdate = resolve;
  });
  peers[0].terminate();
  await attempt2Dialed;
  expect(emit).toHaveBeenCalledWith(
    1,
    expect.objectContaining({
      callId: 'reconnect-call',
      event: { type: 'realtime-reconnecting', attempt: 1, maxAttempts: 3 },
    }),
  );
  expect(emit).toHaveBeenCalledWith(
    1,
    expect.objectContaining({
      callId: 'reconnect-call',
      event: { type: 'realtime-reconnecting', attempt: 2, maxAttempts: 3 },
    }),
  );
  // Pending task result arrives while reconnecting -> must NOT be dropped!
  nativeResultCb?.('task-inflight', '本周合并了 3 个 PR');
  // readSpeech during reconnect cleanly finishes without throwing.
  await expect(service.readSpeech(1, 'reconnect-call', 'old-item')).resolves.toEqual({
    pcm: expect.any(ArrayBuffer),
    done: true,
  });
  releaseNextSessionUpdate?.();

  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        callId: 'reconnect-call',
        event: { type: 'realtime-reconnected' },
      }),
    ),
  );
  // Same call kept alive: no error event emitted, dialogue not ended, reconnect context sent.
  expect(emit).not.toHaveBeenCalledWith(
    1,
    expect.objectContaining({ event: expect.objectContaining({ type: 'error' }) }),
  );
  expect(dialogue.end).not.toHaveBeenCalled();
  expect(dialogue.nativeReconnectContext).toHaveBeenCalled();
  const sessionUpdates = received.filter((e) => e.type === 'session.update');
  expect(sessionUpdates).toHaveLength(2);
  expect(sessionUpdates[1].session.instructions).toContain('查一下这周的 PR');
  // Buffered task result delivered immediately after reconnect.
  const deliveredResult = received.find((e) => e.item?.content?.[0]?.text?.includes('本周合并了 3 个 PR'));
  expect(deliveredResult).toBeTruthy();
  // Muted state restored: subsequent mic PCM is NOT forwarded over the new socket.
  const beforeAudio = received.filter((e) => e.type === 'input_audio_buffer.append').length;
  service.audio(1, 'reconnect-call', new ArrayBuffer(640), undefined, 1);
  await new Promise((r) => setTimeout(r, 30));
  expect(received.filter((e) => e.type === 'input_audio_buffer.append').length).toBe(beforeAudio);
});

it('aborts realtime reconnect if connection config changes and falls back to error when retries exhaust', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  let peer!: WebSocket;
  let rejectAll = false;
  server.on('connection', (socket) => {
    if (rejectAll) {
      socket.terminate();
      return;
    }
    peer = socket;
    socket.on('message', (bytes) => {
      const e = JSON.parse(bytes.toString());
      if (e.type === 'session.update')
        socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
    });
  });

  const makeService = (getApiKey: () => string) => {
    const emit = vi.fn();
    const dialogue = {
      start: vi.fn(async () => {}),
      end: vi.fn(async () => {}),
      nativeContext: () => 'Cindy',
      beginNativeTurn: vi.fn(),
      nativeTurn: vi.fn(() => true),
      nativeHandoff: vi.fn(async () => true),
      nativeInterrupt: vi.fn(),
    };
    const service = new VoiceConversationService({
      owner: () => 'owner-a',
      hasDictation: () => false,
      assertCompanion: async () => {},
      models: () => [],
      createDialogue: () => dialogue as unknown as CompanionCallDialogue,
      realtimeConnection: () => ({
        protocol: 'openai-realtime',
        url: `ws://127.0.0.1:${address.port}`,
        headers: { Authorization: `Bearer ${getApiKey()}` },
      }),
      realtimeReconnectDelaysMs: [10, 10],
      createProvider: vi.fn(async (): Promise<never> => {
        throw new Error('no asr');
      }),
      connection: vi.fn((): never => {
        throw new Error('no tts');
      }),
      fetch: vi.fn(),
      emit,
    });
    cleanups.push(async () => {
      await service.end(1);
    });
    return { service, emit };
  };
  cleanups.push(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const selection = {
    mode: 'realtime' as const,
    providerId: 'xd',
    modelId: 'cindy/realtime',
    protocol: 'openai-realtime' as const,
    voice: 'marin',
    botId: 'buddy',
    sessionId: 'canonical',
    callId: 'exhaust-call',
  };

  // Exhaust retries -> emits error after 2 attempts.
  const first = makeService(() => 'key-1');
  await first.service.start(1, selection);
  rejectAll = true;
  peer.terminate();
  await vi.waitFor(() =>
    expect(first.emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ callId: 'exhaust-call', event: { type: 'error', text: '' } }),
    ),
  );
  expect(
    first.emit.mock.calls.filter(([, e]) => e.event.type === 'realtime-reconnecting'),
  ).toHaveLength(2);
  await first.service.end(1);

  // Key rotation before reconnect -> aborts immediately without dialing a new socket.
  rejectAll = false;
  let key = 'key-1';
  const second = makeService(() => key);
  await second.service.start(1, { ...selection, callId: 'key-change-call' });
  key = 'key-2';
  peer.terminate();
  await vi.waitFor(() =>
    expect(second.emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ callId: 'key-change-call', event: { type: 'error', text: '' } }),
    ),
  );
  expect(
    second.emit.mock.calls.filter(([, e]) => e.event.type === 'realtime-reconnecting'),
  ).toHaveLength(0);
});

it('runs local dictation ASR as a passive non-fatal subtitle sidecar on openai-realtime calls', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  server.on('connection', (socket) => {
    socket.on('message', (bytes) => {
      const e = JSON.parse(bytes.toString());
      if (e.type === 'session.update')
        socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
    });
  });

  const onSegment = vi.fn<(cb: (seg: { id: string; text: string; final: boolean }) => void) => void>();
  const onEvent = vi.fn<(cb: (event: any) => void) => void>();
  const appendAudio = vi.fn();
  const stop = vi.fn(async () => {});
  const dispose = vi.fn(async () => {});
  const provider = {
    start: vi.fn(async () => {}),
    stop,
    dispose,
    appendAudio,
    flushAudio: vi.fn(async () => {}),
    onSegment,
    onEvent,
  };
  const createProvider = vi.fn(async () => provider);
  const sidecarUserTurn = vi.fn(() => true);
  const dialogue = {
    start: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    nativeContext: () => 'Cindy',
    beginNativeTurn: vi.fn(),
    nativeTurn: vi.fn(() => true),
    sidecarUserTurn,
    nativeHandoff: vi.fn(async () => true),
    nativeInterrupt: vi.fn(),
  };
  const emit = vi.fn();
  const service = new VoiceConversationService({
    owner: () => 'owner-a',
    hasDictation: () => false,
    assertCompanion: async () => {},
    models: () => [],
    createDialogue: () => dialogue as unknown as CompanionCallDialogue,
    realtimeConnection: () => ({
      protocol: 'openai-realtime',
      url: `ws://127.0.0.1:${address.port}`,
      headers: {},
    }),
    createProvider: createProvider as any,
    connection: vi.fn((): never => {
      throw new Error('TTS must not start');
    }),
    fetch: vi.fn(),
    emit,
  });
  cleanups.push(async () => {
    await service.end(1);
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((r) => server.close(() => r()));
  });

  await service.start(1, {
    mode: 'realtime',
    providerId: 'xd',
    modelId: 'cindy/realtime',
    protocol: 'openai-realtime',
    voice: 'marin',
    botId: 'buddy',
    sessionId: 'canonical',
    callId: 'sidecar-call',
  });
  await vi.waitFor(() => expect(onSegment).toHaveBeenCalled());

  // Mic PCM feeds both realtime and the local ASR sidecar.
  service.audio(1, 'sidecar-call', new ArrayBuffer(640), undefined, 0);
  await vi.waitFor(() => expect(appendAudio).toHaveBeenCalled());

  // Live draft streams to renderer; finalized utterance records into dialogue and forwards to renderer.
  const pushSegment = onSegment.mock.calls.at(-1)![0];
  pushSegment({ id: 'seg-1', text: '那 Anthropic', final: false });
  expect(emit).toHaveBeenCalledWith(
    1,
    expect.objectContaining({
      callId: 'sidecar-call',
      event: { type: 'draft', text: '那 Anthropic' },
    }),
  );
  pushSegment({ id: 'seg-1', text: '那 Anthropic 股票现在多少钱？', final: true });
  // VoiceConversationInput settles finalized segments after the 1.25s silence window.
  await vi.waitFor(
    () =>
      expect(sidecarUserTurn).toHaveBeenCalledWith(
        expect.any(String),
        '那 Anthropic 股票现在多少钱？',
      ),
    { timeout: 3_000 },
  );
  expect(emit).toHaveBeenCalledWith(
    1,
    expect.objectContaining({
      callId: 'sidecar-call',
      event: expect.objectContaining({ type: 'utterance', text: '那 Anthropic 股票现在多少钱？' }),
    }),
  );

  // Sidecar error must degrade silently without emitting an error or ending the live realtime call!
  onEvent.mock.calls.at(-1)![0]({ type: 'error', message: 'asr disconnected' });
  await vi.waitFor(() => expect(stop).toHaveBeenCalled());
  expect(emit).not.toHaveBeenCalledWith(
    1,
    expect.objectContaining({ event: expect.objectContaining({ type: 'error' }) }),
  );
  expect(hasVoiceConversationLease()).toBe(true);
});
