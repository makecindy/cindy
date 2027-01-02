import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';
import { VoiceConversationService } from '../service.js';
import { hasVoiceConversationLease, isVoiceConversationSleeping } from '../lease.js';
import { SpeechError } from '../speechError.js';
import {
  VoiceCallContext,
  nativeVoiceCallInstructions,
  type NativeVoiceCallReference,
} from '@cindy/maker-core';
import type { CompanionCallDialogue } from '../dialogue.js';
import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';
import { CINDY_REALTIME_MODEL_ID, type RealtimeVoiceGuide } from '../../../shared/realtimeVoice.js';
import { resolveRealtimeConnection, type RealtimeConnection } from '../realtimeModels.js';

vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({
  createOutboundHttpAgent: async () => undefined,
}));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture(
  protocol: 'qwen-audio-realtime' | 'openai-realtime' | 'glm-realtime' = 'qwen-audio-realtime',
  rejectStatus?: number,
  onSessionUpdateOrExtraDeps?:
    | ((socket: WebSocket, update: { event_id?: string; session: object }) => void)
    | { realtimeDialRetryDelaysMs?: readonly number[] },
  extraDepsArg?: { realtimeDialRetryDelaysMs?: readonly number[] },
) {
  const onSessionUpdate =
    typeof onSessionUpdateOrExtraDeps === 'function' ? onSessionUpdateOrExtraDeps : undefined;
  const extraDeps =
    typeof onSessionUpdateOrExtraDeps === 'object' ? onSessionUpdateOrExtraDeps : extraDepsArg;
  const handshakeLocales: (string | undefined)[] = [];
  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: ({ req }, done) => {
      handshakeLocales.push(req.headers['accept-language']);
      if (rejectStatus === undefined) done(true);
      else done(false, rejectStatus, 'fixture-response', { 'X-Fixture': 'fixture-header' });
    },
  });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  const received: any[] = [];
  let peer!: WebSocket;
  const dialogue = {
    start: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    nativeContext: vi.fn<() => string | NativeVoiceCallReference>(() => 'companion'),
    beginNativeTurn: vi.fn(),
    nativeTurn: vi.fn(() => true),
    nativeHandoff: vi.fn(async () => true),
    nativeInterrupt: vi.fn(),
  };
  let nativeResultCb: ((taskId: string, text: string) => void) | undefined;
  server.on('connection', (socket) => {
    peer = socket;
    socket.on('message', (bytes) => {
      const e = JSON.parse(bytes.toString());
      received.push(e);
      if (e.type === 'session.update') {
        if (onSessionUpdate) onSessionUpdate(socket, e);
        else socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
      }
    });
  });
  const deps = {
    owner: vi.fn(() => 'owner-a'),
    hasDictation: () => false,
    assertCompanion: vi.fn(async () => {}),
    models: () => [],
    createDialogue: (
      _sel: unknown,
      _emitRecord: unknown,
      onResult: (taskId: string, text: string) => void,
    ) => {
      nativeResultCb = onResult;
      return dialogue as unknown as CompanionCallDialogue;
    },
    realtimeConnection: (): RealtimeConnection => ({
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
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ...extraDeps,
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
    handshakeLocales,
    server,
    send: (e: object) => peer.send(JSON.stringify(e)),
    emitTaskResult: (taskId: string, text: string) => nativeResultCb?.(taskId, text),
  };
}

it('sleeps a live realtime call in place, ignores audio and task results, and resumes on the same lease', async () => {
  const f = await fixture();
  await f.service.start(1, f.selection);
  expect(f.server.clients.size).toBe(1);
  expect(isVoiceConversationSleeping()).toBe(false);

  const slept = await f.service.setCallSleeping(1, f.selection.callId, true);
  expect(hasVoiceConversationLease()).toBe(true);
  expect(isVoiceConversationSleeping()).toBe(true);
  await vi.waitFor(() => expect(f.server.clients.size).toBe(0));
  const receivedWhileSleeping = f.received.length;
  f.service.audio(1, f.selection.callId, new ArrayBuffer(640), undefined, slept.inputGeneration);
  f.emitTaskResult('task-sleep-1', '后台巡检完成');
  await new Promise((resolve) => setImmediate(resolve));
  expect(f.server.clients.size).toBe(0);
  expect(f.received.length).toBe(receivedWhileSleeping);
  expect(f.received.some((event) => event.item?.content?.[0]?.text?.includes('后台巡检完成'))).toBe(
    false,
  );

  const woke = await f.service.setCallSleeping(1, f.selection.callId, false);
  expect(isVoiceConversationSleeping()).toBe(false);
  expect(woke.inputGeneration).toBeGreaterThan(slept.inputGeneration);
  await vi.waitFor(() => expect(f.server.clients.size).toBe(1));
  await vi.waitFor(() =>
    expect(
      f.received.some((event) => event.item?.content?.[0]?.text?.includes('后台巡检完成')),
    ).toBe(true),
  );
  f.service.audio(1, f.selection.callId, new ArrayBuffer(640), undefined, slept.inputGeneration);
  await new Promise((resolve) => setImmediate(resolve));
  expect(f.received.filter((event) => event.type === 'input_audio_buffer.append')).toHaveLength(0);
  f.service.audio(1, f.selection.callId, new ArrayBuffer(640), undefined, woke.inputGeneration);
  await vi.waitFor(() =>
    expect(f.received.filter((event) => event.type === 'input_audio_buffer.append')).toHaveLength(1),
  );
});

it('tears down a hotword realtime start whose authorization is revoked during initialization', async () => {
  const f = await fixture();
  let authorized = true;
  const opening = f.service.start(1, f.selection, { isWakeAuthorized: () => authorized });
  authorized = false;
  await expect(opening).rejects.toThrow('VOICE_WAKE_REVOKED');
  expect(hasVoiceConversationLease()).toBe(false);
  await vi.waitFor(() => expect(f.server.clients.size).toBe(0));
});

it.each(['start', 'wake'])(
  'cancels a revoked realtime hotword %s before reporting a failed dial',
  async (action) => {
    let authorized = true;
    let rejectDial = action === 'start';
    const f = await fixture('qwen-audio-realtime', undefined, (socket, update) => {
      if (!rejectDial) {
        socket.send(JSON.stringify({ type: 'session.updated', session: update.session }));
        return;
      }
      authorized = false;
      socket.close(1008);
    });
    if (action === 'wake') {
      await f.service.start(1, f.selection);
      await f.service.setCallSleeping(1, f.selection.callId, true);
      rejectDial = true;
    }
    const isWakeAuthorized = () => authorized;
    const opening =
      action === 'start'
        ? f.service.start(1, f.selection, { isWakeAuthorized })
        : f.service.setCallSleeping(1, f.selection.callId, false, isWakeAuthorized);
    await expect(opening).rejects.toMatchObject({ code: 'VOICE_WAKE_REVOKED' });
    expect(f.deps.emit.mock.calls.some(([, e]) => e.event.type === 'error')).toBe(false);
    expect(hasVoiceConversationLease()).toBe(action === 'wake');
    expect(isVoiceConversationSleeping()).toBe(action === 'wake');
    expect(f.handshakeLocales).toHaveLength(action === 'start' ? 1 : 2);
    await vi.waitFor(() => expect(f.server.clients.size).toBe(0));
  },
);

it.each(['ready', 'failed'])(
  'keeps results queued when a revoked realtime hotword reconnect ends %s',
  async (outcome) => {
    let authorized = true;
    let attempts = 0;
    const f = await fixture('openai-realtime', undefined, (socket, update) => {
      attempts++;
      if (attempts === 2) return socket.close(1011);
      if (attempts === 3) {
        authorized = false;
        if (outcome === 'failed') return socket.close(1008);
      }
      socket.send(JSON.stringify({ type: 'session.updated', session: update.session }));
    });
    const service = new VoiceConversationService({ ...f.deps, realtimeReconnectDelaysMs: [0, 0] });
    cleanups.unshift(async () => {
      await service.end(1);
    });
    await service.start(1, f.selection);
    await service.setCallSleeping(1, f.selection.callId, true);
    f.emitTaskResult('queued', 'pending-result');
    f.deps.emit.mockClear();
    const waking = service.setCallSleeping(1, f.selection.callId, false, () => authorized);
    await expect(waking).rejects.toMatchObject({ code: 'VOICE_WAKE_REVOKED' });
    expect(isVoiceConversationSleeping()).toBe(true);
    expect(f.handshakeLocales).toHaveLength(3);
    expect(f.deps.emit).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.server.clients.size).toBe(0));
    const results = () =>
      f.received.filter((e) => e.item?.content?.[0]?.text?.includes('pending-result'));
    expect(results()).toHaveLength(0);
    await service.setCallSleeping(1, f.selection.callId, false);
    await vi.waitFor(() => expect(results()).toHaveLength(1));
  },
);

it.each(['reconnect', 'standby'] as const)(
  'retires a pending %s before a new wake even if the old guide finishes late',
  async (source) => {
    const { deps, server, selection, emitTaskResult, received } = await fixture('openai-realtime');
    const guide = Promise.withResolvers<undefined>();
    const realtimeGuide = vi.fn(async () => undefined);
    const service = new VoiceConversationService({
      ...deps,
      realtimeGuide,
      realtimeReconnectDelaysMs: [0, 0],
    });
    cleanups.unshift(() => service.end(1));
    const { callId } = selection;
    await service.start(1, { ...selection, providerId: 'xd', agent: undefined });
    realtimeGuide.mockReturnValueOnce(guide.promise);
    if (source === 'standby') await service.setInputMuted(1, callId, true);
    for (const socket of server.clients) socket.close(1011);
    if (source === 'standby') {
      await vi.waitFor(() =>
        expect(deps.log.info).toHaveBeenCalledWith('realtime muted standby entered', expect.anything()),
      );
      emitTaskResult('task', 'standby-result');
    }
    await vi.waitFor(() => expect(realtimeGuide).toHaveBeenCalledTimes(2));
    await service.setCallSleeping(1, callId, true);
    deps.emit.mockClear();
    const fresh = Promise.withResolvers<undefined>();
    if (source === 'standby') realtimeGuide.mockReturnValueOnce(fresh.promise);
    const waking = service.setCallSleeping(1, callId, false);
    await vi.waitFor(() => expect(realtimeGuide).toHaveBeenCalledTimes(3));
    if (source === 'reconnect') {
      await waking;
      guide.reject(new Error('obsolete guide'));
      await new Promise((resolve) => setImmediate(resolve));
    } else {
      guide.resolve(undefined);
      await new Promise((resolve) => setImmediate(resolve));
      fresh.resolve(undefined);
      await waking;
      await vi.waitFor(() =>
        expect(received.filter((event) => event.item?.content?.[0]?.text?.includes('standby-result')))
          .toHaveLength(1),
      );
    }
    expect(realtimeGuide).toHaveBeenCalledTimes(3);
    expect(deps.emit.mock.calls.map(([, update]) => update.event.type)).toEqual(['realtime-model']);
    expect(server.clients.size).toBe(1);
    await service.end(1, callId);
    await vi.waitFor(() => expect(server.clients.size).toBe(0));
  },
);

it('forgets the hotword authorization after a successful wake so normal reconnects still work', async () => {
  const f = await fixture('openai-realtime');
  const service = new VoiceConversationService({ ...f.deps, realtimeReconnectDelaysMs: [0] });
  cleanups.unshift(async () => {
    await service.end(1);
  });
  await service.start(1, f.selection);
  await service.setCallSleeping(1, f.selection.callId, true);
  await vi.waitFor(() => expect(f.server.clients.size).toBe(0));
  const authorized = vi.fn(() => true);
  await service.setCallSleeping(1, f.selection.callId, false, authorized);
  authorized.mockClear().mockReturnValue(false);
  f.deps.emit.mockClear();
  for (const socket of f.server.clients) socket.close(1011);
  await vi.waitFor(() =>
    expect(f.deps.emit.mock.calls.map(([, e]) => e.event.type)).toEqual([
      'realtime-reconnecting',
      'realtime-model',
      'realtime-reconnected',
    ]),
  );
  expect(authorized).not.toHaveBeenCalled();
});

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

it('returns the server-confirmed model on initial realtime start when it differs from the requested alias', async () => {
  const f = await fixture('openai-realtime', undefined, (socket, update) => {
    socket.send(JSON.stringify({
      type: 'session.updated',
      session: { ...update.session, model: 'gpt-realtime-2-2026-09-01' },
    }));
  });
  const selection = {
    ...f.selection,
    providerId: 'xd',
    agent: undefined,
    modelId: 'cindy/realtime',
    voice: 'marin',
  };
  await expect(f.service.start(1, selection)).resolves.toEqual({
    callId: selection.callId,
    serverModel: 'gpt-realtime-2-2026-09-01',
  });
});

it('emits server-confirmed models after standby resume and reconnect, and clears them when the ack omits a model', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  const sockets: WebSocket[] = [];
  let connection = 0;
  let acknowledgeUnmute: (() => void) | undefined;
  let nativeResultCb: ((taskId: string, text: string) => void) | undefined;
  server.on('connection', (socket) => {
    sockets.push(socket);
    const index = connection++;
    socket.on('message', (bytes) => {
      const e = JSON.parse(bytes.toString());
      if (e.type !== 'session.update') return;
      const acknowledge = () => {
        const session = { ...e.session };
        if (index === 0) session.model = 'gpt-realtime-2-2026-09-01';
        else if (index === 1) session.model = 'gpt-realtime-2-2026-10-01';
        else if (index === 3) session.model = 'gpt-realtime-2-2026-10-02';
        else delete session.model;
        socket.send(JSON.stringify({ type: 'session.updated', session }));
      };
      if (index === 2) acknowledgeUnmute = acknowledge;
      else acknowledge();
    });
  });
  const dialogue = {
    start: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    nativeContext: () => 'Cindy',
    beginNativeTurn: vi.fn(),
    nativeTurn: vi.fn(() => true),
    nativeHandoff: vi.fn(async () => true),
    nativeInterrupt: vi.fn(),
  };
  const emit = vi.fn();
  const infoLog = vi.fn();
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
    realtimeReconnectDelaysMs: [10, 10],
    createProvider: vi.fn(async (): Promise<never> => {
      throw new Error('no sidecar');
    }),
    connection: vi.fn((): never => {
      throw new Error('TTS must not start');
    }),
    fetch: vi.fn(),
    emit,
    log: { debug: vi.fn(), info: infoLog, warn: vi.fn() },
  });
  cleanups.push(async () => {
    await service.end(1);
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const started = await service.start(1, {
    mode: 'realtime',
    providerId: 'xd',
    modelId: 'cindy/realtime',
    protocol: 'openai-realtime',
    voice: 'marin',
    botId: 'buddy',
    sessionId: 'canonical',
    callId: 'model-call',
  });
  expect(started).toEqual({
    callId: 'model-call',
    serverModel: 'gpt-realtime-2-2026-09-01',
  });
  await service.setInputMuted(1, 'model-call', true);
  sockets[0]!.close(1001);
  await vi.waitFor(() =>
    expect(
      infoLog.mock.calls.filter(([msg]) => msg === 'realtime muted standby entered'),
    ).toHaveLength(1),
  );
  nativeResultCb?.('task-model', 'done');
  await vi.waitFor(() => expect(sockets).toHaveLength(2));
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(1, {
      callId: 'model-call',
      inputGeneration: expect.any(Number),
      event: { type: 'realtime-model', serverModel: 'gpt-realtime-2-2026-10-01' },
    }),
  );
  sockets[1]!.close(1001);
  await vi.waitFor(() =>
    expect(
      infoLog.mock.calls.filter(([msg]) => msg === 'realtime muted standby entered'),
    ).toHaveLength(2),
  );
  const unmuting = service.setInputMuted(1, 'model-call', false);
  await vi.waitFor(() => expect(acknowledgeUnmute).toBeDefined());
  acknowledgeUnmute?.();
  await unmuting;
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(1, {
      callId: 'model-call',
      inputGeneration: expect.any(Number),
      event: { type: 'realtime-model' },
    }),
  );
  sockets[2]!.close(1011);
  await vi.waitFor(() => expect(sockets).toHaveLength(4));
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(1, {
      callId: 'model-call',
      inputGeneration: expect.any(Number),
      event: { type: 'realtime-model', serverModel: 'gpt-realtime-2-2026-10-02' },
    }),
  );
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(1, {
      callId: 'model-call',
      inputGeneration: expect.any(Number),
      event: { type: 'realtime-reconnected' },
    }),
  );
});

it.each(['accepted', 'rejected'] as const)('uses the refreshed guide on a new connection without granting another refresh (%s)', async outcome => {
  const guide = (voice: string, max: number): RealtimeVoiceGuide => ({
    voices: [{ id: voice, name: voice }], defaultVoiceId: voice,
    speed: { min: 0.5, max, default: 1 }, tools: { supported: true },
    inputTranscription: { supported: false },
  });
  let current = guide('old', 2);
  const sockets: WebSocket[] = [];
  const f = await fixture('openai-realtime', undefined, (socket, update) => {
    sockets.push(socket);
    if (sockets.length === 2) return socket.close(1011);
    if (sockets.length === 1 || outcome === 'rejected') {
      socket.send(JSON.stringify({
        type: 'error', error: { code: 'realtime_guide_outdated', type: 'invalid_request_error',
          param: 'session.audio.output.speed', event_id: update.event_id },
      }));
    } else socket.send(JSON.stringify({ type: 'session.updated', session: update.session }));
  });
  const readGuide = vi.fn(async (_id: string, force: boolean) => {
    if (force) current = guide('new', 1.25);
    return current;
  });
  const service = new VoiceConversationService({ ...f.deps, realtimeGuide: readGuide });
  cleanups.unshift(async () => { await service.end(1); });
  const selection = {
    ...f.selection, providerId: 'xd', agent: undefined, modelId: 'cindy/example-voice', voice: 'old', speed: 2,
  };
  const start = service.start(1, selection);
  if (outcome === 'accepted') await expect(start).resolves.toMatchObject({ callId: selection.callId });
  else await expect(start).rejects.toThrow('realtime_guide_outdated');

  expect(sockets).toHaveLength(3);
  expect(sockets[0]).toBe(sockets[1]);
  expect(sockets[2]).not.toBe(sockets[1]);
  expect(f.received.filter(e => e.type === 'session.update').map(e => e.session.audio.output)).toEqual([
    expect.objectContaining({ voice: 'old', speed: 2 }),
    expect.objectContaining({ voice: 'new', speed: 1 }),
    expect.objectContaining({ voice: 'new', speed: 1 }),
  ]);
  expect(readGuide.mock.calls.map(([, force]) => force)).toEqual([false, true, false]);
  expect(f.deps.emit.mock.calls.filter(([, event]) => event.event.type === 'error')).toHaveLength(outcome === 'rejected' ? 1 : 0);
});

it.each([401, 503])('logs only bounded route details on an HTTP %i WebSocket refusal', async (status) => {
  const f = await fixture('openai-realtime', status, { realtimeDialRetryDelaysMs: [] });
  const baseUrl = f.deps.realtimeConnection().url.replace('ws:', 'http:') + '/fixture-path';
  const privateId = 'fixture-private-provider';
  const privateModel = 'fixture-private-model';
  const gateway = status === 401;
  const selection = {
    ...f.selection,
    callId: 'a98d722a-c455-497e-b480-81ad5f514235',
    providerId: gateway ? 'xd' : privateId,
    modelId: gateway ? CINDY_REALTIME_MODEL_ID : privateModel,
    agent: gateway ? undefined : f.selection.agent,
  };
  const privateProvider = buildUserProvider({
    id: privateId,
    name: privateId,
    runtimes: {
      codex: {
        baseUrl,
        wireProtocol: 'openai-chat',
        models: [{ id: privateModel, name: privateModel, mode: 'realtime', modalities: { input: ['audio'], output: ['audio'] } }],
      },
    },
  });
  f.deps.realtimeConnection = () => resolveRealtimeConnection({
    catalog: {
      ...BUNDLED_CATALOG,
      providers: gateway ? BUNDLED_CATALOG.providers : [privateProvider],
    },
    gatewayAllowed: gateway,
    gatewayModels: gateway ? [{
      id: selection.modelId, mode: 'realtime', availability: 'available',
      modalities: { input: ['audio'], output: ['audio'] },
    }] : [],
    disabled: () => false,
    readKey: () => 'fixture-byok-key',
    gatewayConnection: () => ({ baseUrl, apiKey: 'fixture-gateway-key' }),
  }, selection);

  f.dialogue.nativeContext.mockReturnValue({ companionName: 'Cindy', identity: '', locale: 'ja' });
  await expect(f.service.start(1, selection)).rejects.toThrow('realtime_unavailable');
  expect(f.handshakeLocales).toEqual([gateway ? 'ja' : undefined]);
  expect(f.deps.log.warn).toHaveBeenCalledExactlyOnceWith('realtime session disconnected', {
    callId: selection.callId,
    provider: gateway ? 'xd' : 'custom',
    requestedModel: 'custom',
    credentialSource: gateway ? 'gateway' : 'byok',
    protocol: 'openai-realtime',
    stage: 'websocket_handshake',
    httpStatus: status,
    reason: 'socket_error',
    recoverable: status === 503,
    wasReady: false,
    uptimeMs: expect.any(Number),
  });
  expect(f.deps.emit).toHaveBeenCalledWith(1, expect.objectContaining({
    callId: selection.callId,
    event: { type: 'error', text: '' },
  }));
  expect(hasVoiceConversationLease()).toBe(false);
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

it.each([
  { locale: 'zh-TW', header: 'zh-TW' },
  { locale: 'zh_CN', header: 'zh-CN' },
  { locale: '', header: undefined },
  { locale: undefined, header: undefined },
  { locale: '*', header: undefined },
  { locale: 'en\r\nother: value', header: undefined },
])('sends the gateway handshake locale for calls only ($locale)', async ({ locale, header }) => {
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
  const connection = f.deps.realtimeConnection();
  f.deps.realtimeConnection = () => ({
    ...connection,
    diagnostics: { provider: 'xd', requestedModel: gatewaySelection.modelId, credentialSource: 'gateway' },
  });
  const reference = { companionName: 'Cindy', identity: '', locale };
  f.dialogue.nativeContext.mockReturnValue(reference);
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
  expect(f.handshakeLocales).toEqual([undefined, header]);
  expect(sessionUpdates[1].session.instructions).toBe(nativeVoiceCallInstructions(reference));
  expect(sessionUpdates[0].session.audio.input).toEqual({ turn_detection: null });
  expect(sessionUpdates[1].session.audio.input.transcription).toBeUndefined();
  expect(sessionUpdates[0].session.audio.output.speed).toBe(1.1);
  expect(sessionUpdates[1].session.audio.output.speed).toBe(1.1);
  await f.service.end(1, 'gw-call');
  expect(hasVoiceConversationLease()).toBe(false);
});

it.each([false, true])(
  'auto-reconnects a dropped realtime call in place with call context, muted state, and pending task results (DashScope: %s)',
  async (gatewayNative) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  const received: any[] = [];
  const peers: WebSocket[] = [];
  const handshakeLocales: (string | undefined)[] = [];
  const controllerLocale = 'zh-CN';
  let callLocale = 'en';
  let nativeResultCb: ((taskId: string, text: string) => void) | undefined;
  let dropNextConnection = false;
  let holdNextSessionUpdate: (() => void) | undefined;
  let releaseNextSessionUpdate: (() => void) | undefined;
  server.on('connection', (socket, request) => {
    peers.push(socket);
    handshakeLocales.push(request.headers['accept-language']);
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
    nativeContext: () => ({ companionName: 'Cindy', locale: callLocale, identity: '你是 Cindy' }),
    nativeReconnectContext: vi.fn(() => ({
      companionName: 'Cindy',
      locale: callLocale,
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
    createDialogue: (_sel, _emitRecord, onResult, _onProgress, locale) => {
      nativeResultCb = onResult;
      callLocale = locale ?? 'en';
      return dialogue as unknown as CompanionCallDialogue;
    },
    realtimeConnection: () => ({
      protocol: gatewayNative ? 'qwen-audio-realtime' : 'openai-realtime',
      ...(gatewayNative ? { gatewayNative: true } : {}),
      url: `ws://127.0.0.1:${address.port}`,
      headers: {},
      diagnostics: { provider: 'xd', requestedModel: CINDY_REALTIME_MODEL_ID, credentialSource: 'gateway' },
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
  await service.start(1, selection, { locale: controllerLocale });

  dropNextConnection = true;
  const attempt2Dialed = new Promise<void>((resolve) => {
    holdNextSessionUpdate = resolve;
  });
  if (gatewayNative) peers[0].close(1011);
  else peers[0].terminate();
  await attempt2Dialed;
  await service.setInputMuted(1, 'reconnect-call', true);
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
  nativeResultCb?.('task-inflight', '本周合并了 3 个 PR');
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
  expect(emit).not.toHaveBeenCalledWith(
    1,
    expect.objectContaining({ event: expect.objectContaining({ type: 'error' }) }),
  );
  expect(dialogue.end).not.toHaveBeenCalled();
  expect(dialogue.nativeReconnectContext).toHaveBeenCalled();
  const sessionUpdates = received.filter((e) => e.type === 'session.update');
  expect(sessionUpdates).toHaveLength(2);
  expect(handshakeLocales).toEqual([controllerLocale, controllerLocale, controllerLocale]);
  expect(sessionUpdates[0].session.instructions).toBe(nativeVoiceCallInstructions(dialogue.nativeContext()));
  if (gatewayNative) {
    expect(sessionUpdates[1].session.instructions).not.toContain('查一下这周的 PR');
    const secondSetup = received.indexOf(sessionUpdates[1]);
    expect(received.slice(secondSetup + 1, secondSetup + 3).map((e) => e.item)).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '查一下这周的 PR' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '好，我让后台去查一下。' }] },
    ]);
    const resultIdx = received.findIndex((e) => e.item?.content?.[0]?.text?.includes('本周合并了 3 个 PR'));
    expect(resultIdx).toBeGreaterThan(secondSetup + 2);
    expect(received[resultIdx + 1]?.item?.role).toBe('user');
    expect(String(received[resultIdx + 1]?.item?.id).startsWith('qt_')).toBe(true);
    expect(received[resultIdx + 1]?.item?.content?.[0]?.text).toContain('taskResult');
    expect(received[resultIdx + 2]?.type).toBe('response.create');
  } else {
    expect(sessionUpdates[1].session.instructions).toBe(nativeVoiceCallInstructions(dialogue.nativeReconnectContext()));
    expect(sessionUpdates[1].session.instructions).toContain('查一下这周的 PR');
  }
  const deliveredResult = received.find((e) => e.item?.content?.[0]?.text?.includes('本周合并了 3 个 PR'));
  expect(deliveredResult).toBeTruthy();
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

  service.audio(1, 'sidecar-call', new ArrayBuffer(640), undefined, 0);
  await vi.waitFor(() => expect(appendAudio).toHaveBeenCalled());

  const pushSegment = onSegment.mock.calls.at(-1)![0];
  pushSegment({ id: 'seg-1', text: '那 Anthropic', final: false });
  expect(emit).toHaveBeenCalledWith(
    1,
    expect.objectContaining({
      callId: 'sidecar-call',
      event: { type: 'draft', text: '那 Anthropic' },
    }),
  );
  vi.useFakeTimers();
  const timerNow = Date.now;
  const wallClock = vi.spyOn(Date, 'now');
  try {
    pushSegment({ id: 'seg-1', text: '那 Anthropic 股票现在多少钱？', final: true });
    wallClock.mockImplementation(() => timerNow() - 1);
    await vi.advanceTimersByTimeAsync(1_250);
    expect(sidecarUserTurn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sidecarUserTurn).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      '那 Anthropic 股票现在多少钱？',
    );
  } finally {
    wallClock.mockRestore();
    vi.useRealTimers();
  }
  expect(emit).toHaveBeenCalledWith(
    1,
    expect.objectContaining({
      callId: 'sidecar-call',
      event: expect.objectContaining({ type: 'utterance', text: '那 Anthropic 股票现在多少钱？' }),
    }),
  );

  onEvent.mock.calls.at(-1)![0]({ type: 'error', message: 'asr disconnected' });
  await vi.waitFor(() => expect(stop).toHaveBeenCalled());
  expect(emit).not.toHaveBeenCalledWith(
    1,
    expect.objectContaining({ event: expect.objectContaining({ type: 'error' }) }),
  );
  expect(hasVoiceConversationLease()).toBe(true);
});

it('parks in muted standby on idle disconnect without reconnecting, then wakes on taskResult and unmute', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  const peers: WebSocket[] = [];
  const received: any[] = [];
  let acknowledgeWake: (() => void) | undefined;
  let nativeResultCb: ((taskId: string, text: string) => void) | undefined;
  server.on('connection', (socket) => {
    peers.push(socket);
    const connection = peers.length;
    socket.on('message', (bytes) => {
      const e = JSON.parse(bytes.toString());
      received.push(e);
      if (e.type === 'session.update') {
        const acknowledge = () =>
          socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
        if (connection === 3) acknowledgeWake = acknowledge;
        else acknowledge();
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
      callResumeTurns: [{ role: 'user', content: '上一句前文' }],
    })),
    beginNativeTurn: vi.fn(),
    nativeTurn: vi.fn(() => true),
    nativeHandoff: vi.fn(async () => true),
    nativeInterrupt: vi.fn(),
  };
  const emit = vi.fn();
  const infoLog = vi.fn();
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
    realtimeReconnectDelaysMs: [10, 10],
    createProvider: vi.fn(async (): Promise<never> => {
      throw new Error('no sidecar');
    }),
    connection: vi.fn((): never => {
      throw new Error('TTS must not start');
    }),
    fetch: vi.fn(),
    emit,
    log: { debug: vi.fn(), info: infoLog, warn: vi.fn() },
  });
  cleanups.push(async () => {
    await service.end(1);
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((r) => server.close(() => r()));
  });

  await service.start(1, {
    mode: 'realtime',
    providerId: 'xd',
    modelId: 'cindy/realtime-pro',
    protocol: 'openai-realtime',
    voice: 'marin',
    botId: 'buddy',
    sessionId: 'canonical',
    callId: 'standby-call',
  });
  await service.setInputMuted(1, 'standby-call', true);

  peers[0].close(1001);
  await vi.waitFor(() =>
    expect(infoLog).toHaveBeenCalledWith(
      'realtime muted standby entered',
      expect.objectContaining({ callId: 'standby-call', closeCode: 1001 }),
    ),
  );
  await new Promise((r) => setTimeout(r, 40));
  expect(peers).toHaveLength(1);
  expect(emit).not.toHaveBeenCalledWith(
    1,
    expect.objectContaining({ event: expect.objectContaining({ type: 'realtime-reconnecting' }) }),
  );
  expect(emit).not.toHaveBeenCalledWith(
    1,
    expect.objectContaining({ event: expect.objectContaining({ type: 'error' }) }),
  );
  expect(hasVoiceConversationLease()).toBe(true);

  nativeResultCb?.('task-standby-1', '后台巡检完成，无报错');
  await vi.waitFor(() => expect(peers).toHaveLength(2));
  await vi.waitFor(() =>
    expect(
      received.some((e) => e.item?.content?.[0]?.text?.includes('后台巡检完成，无报错')),
    ).toBe(true),
  );

  peers[1].close(1001);
  await vi.waitFor(() =>
    expect(
      infoLog.mock.calls.filter(([msg]) => msg === 'realtime muted standby entered'),
    ).toHaveLength(2),
  );
  expect(peers).toHaveLength(2);

  nativeResultCb?.('task-standby-2', '另一项后台任务完成');
  await vi.waitFor(() => expect(acknowledgeWake).toBeDefined());
  const onUnmuted = vi.fn();
  const unmute = service.setInputMuted(1, 'standby-call', false);
  void unmute.then(onUnmuted, onUnmuted);
  await Promise.resolve();
  expect(onUnmuted).not.toHaveBeenCalled();
  acknowledgeWake?.();
  const unmuted = await unmute;
  expect(peers).toHaveLength(3);
  const beforeAudio = received.filter((e) => e.type === 'input_audio_buffer.append').length;
  service.audio(1, 'standby-call', new ArrayBuffer(640), undefined, unmuted.inputGeneration);
  await vi.waitFor(() =>
    expect(received.filter((e) => e.type === 'input_audio_buffer.append').length).toBeGreaterThan(
      beforeAudio,
    ),
  );
});

it('auto-recovers the subtitle sidecar with bounded backoff and logs failure reasons', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  server.on('connection', (socket) => {
    socket.on('message', (bytes) => {
      const e = JSON.parse(bytes.toString());
      if (e.type === 'session.update') {
        socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
      }
    });
  });

  const eventCallbacks: Array<(event: any) => void> = [];
  const createProvider = vi.fn(async () => ({
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
    appendAudio: vi.fn(),
    flushAudio: vi.fn(async () => {}),
    onSegment: vi.fn(),
    onEvent: vi.fn((cb: (event: any) => void) => {
      eventCallbacks.push(cb);
    }),
  }));
  const dialogue = {
    start: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    nativeContext: () => 'Cindy',
    beginNativeTurn: vi.fn(),
    nativeTurn: vi.fn(() => true),
    nativeHandoff: vi.fn(async () => true),
    nativeInterrupt: vi.fn(),
  };
  const infoLog = vi.fn();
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
    subtitleReconnectDelaysMs: [15, 15],
    createProvider: createProvider as any,
    connection: vi.fn((): never => {
      throw new Error('TTS must not start');
    }),
    fetch: vi.fn(),
    emit: vi.fn(),
    log: { debug: vi.fn(), info: infoLog, warn: vi.fn() },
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
    callId: 'sidecar-retry-call',
  });
  await vi.waitFor(() => expect(eventCallbacks).toHaveLength(1));

  eventCallbacks[0]!({ type: 'error', message: 'transient hiccup' });
  await vi.waitFor(() => expect(eventCallbacks).toHaveLength(2));
  expect(infoLog).toHaveBeenCalledWith(
    'realtime subtitle sidecar degraded',
    expect.objectContaining({
      callId: 'sidecar-retry-call',
      reason: 'upstream_error',
      attempt: 1,
      maxAttempts: 2,
      willRetry: true,
    }),
  );

  eventCallbacks[1]!({ type: 'disconnected' });
  await vi.waitFor(() => expect(eventCallbacks).toHaveLength(3));
  eventCallbacks[2]!({ type: 'error', message: 'still down' });
  await vi.waitFor(() =>
    expect(infoLog).toHaveBeenCalledWith(
      'realtime subtitle sidecar degraded',
      expect.objectContaining({
        callId: 'sidecar-retry-call',
        reason: 'upstream_error',
        attempt: 3,
        maxAttempts: 2,
        willRetry: false,
      }),
    ),
  );
  await new Promise((r) => setTimeout(r, 40));
  expect(createProvider).toHaveBeenCalledTimes(3);
  expect(hasVoiceConversationLease()).toBe(true);
});

it('suspends and resumes local realtime calls for dictation while preserving prior mute state', async () => {
  const f = await fixture('openai-realtime');
  await f.service.start(1, f.selection);
  expect(f.service.canSuspendForDictation()).toBe(true);

  expect(await f.service.suspendForDictation()).toBe(true);
  expect(f.deps.emit).toHaveBeenCalledWith(
    1,
    expect.objectContaining({
      callId: f.selection.callId,
      event: { type: 'dictation-suspended', suspended: true },
    }),
  );
  const suspendedGen = f.deps.emit.mock.calls.at(-1)![1].inputGeneration;
  const audioCountBefore = f.received.filter((e) => e.type === 'input_audio_buffer.append').length;
  f.service.audio(1, f.selection.callId, new ArrayBuffer(640), undefined, suspendedGen);
  await new Promise((r) => setTimeout(r, 25));
  expect(f.received.filter((e) => e.type === 'input_audio_buffer.append').length).toBe(audioCountBefore);

  await f.service.resumeFromDictation();
  expect(f.deps.emit).toHaveBeenCalledWith(
    1,
    expect.objectContaining({
      callId: f.selection.callId,
      event: { type: 'dictation-suspended', suspended: false },
    }),
  );
  const resumedGen = f.deps.emit.mock.calls.at(-1)![1].inputGeneration;
  f.service.audio(1, f.selection.callId, new ArrayBuffer(640), undefined, resumedGen);
  await vi.waitFor(() =>
    expect(f.received.filter((e) => e.type === 'input_audio_buffer.append').length).toBeGreaterThan(
      audioCountBefore,
    ),
  );

  const beforeMuteAudioCount = f.received.filter((e) => e.type === 'input_audio_buffer.append').length;
  await f.service.setInputMuted(1, f.selection.callId, true);
  await vi.waitFor(() =>
    expect(f.received.filter((e) => e.type === 'input_audio_buffer.append').length).toBeGreaterThan(
      beforeMuteAudioCount,
    ),
  );
  await f.service.suspendForDictation();
  await f.service.resumeFromDictation();
  const mutedResumeGen = f.deps.emit.mock.calls.at(-1)![1].inputGeneration;
  const mutedAudioCount = f.received.filter((e) => e.type === 'input_audio_buffer.append').length;
  f.service.audio(1, f.selection.callId, new ArrayBuffer(640), undefined, mutedResumeGen);
  await new Promise((r) => setTimeout(r, 25));
  expect(f.received.filter((e) => e.type === 'input_audio_buffer.append').length).toBe(mutedAudioCount);
  await f.service.end(1);

  f.deps.emit.mockClear();
  await f.service.start('remote:phone-1', { ...f.selection, callId: 'remote-call' });
  expect(f.service.canSuspendForDictation()).toBe(true);
  expect(await f.service.suspendForDictation()).toBe(true);
  expect(f.deps.emit).not.toHaveBeenCalledWith(
    'remote:phone-1',
    expect.objectContaining({ event: expect.objectContaining({ type: 'dictation-suspended' }) }),
  );
  await f.service.end('remote:phone-1');
});

it('emits dictation-suspended=false when dictation ends while the initial realtime dial is pending', async () => {
  const f = await fixture('openai-realtime');
  let releaseDialogue!: () => void;
  f.dialogue.start.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        releaseDialogue = resolve;
      }),
  );
  const starting = f.service.start(1, { ...f.selection, callId: 'dictation-initial-dial' });
  await vi.waitFor(() => expect(f.deps.assertCompanion).toHaveBeenCalled());
  expect(await f.service.suspendForDictation()).toBe(true);
  expect(f.deps.emit).toHaveBeenCalledWith(
    1,
    expect.objectContaining({
      callId: 'dictation-initial-dial',
      event: { type: 'dictation-suspended', suspended: true },
    }),
  );

  f.deps.emit.mockClear();
  await f.service.resumeFromDictation();
  expect(f.deps.emit).toHaveBeenCalledWith(
    1,
    expect.objectContaining({
      callId: 'dictation-initial-dial',
      event: { type: 'dictation-suspended', suspended: false },
    }),
  );

  releaseDialogue();
  await starting;
  const resumedGeneration = f.deps.emit.mock.calls.at(-1)![1].inputGeneration;
  f.service.audio(1, 'dictation-initial-dial', new ArrayBuffer(640), undefined, resumedGeneration);
  await vi.waitFor(() =>
    expect(f.received.filter((e) => e.type === 'input_audio_buffer.append').length).toBeGreaterThan(0),
  );
  await f.service.end(1);
});

it('stops retrying on gateway 429 quota or x-should-retry=false refusals and retries transient dial failures once', async () => {
  const quotaBody = JSON.stringify({
    error: {
      message: 'Quota exceeded: this request exceeds the available budget. secret-tenant-token',
      type: 'budget_exceeded',
      param: null,
      code: '429',
    },
  });
  type Mode =
    | 'accept'
    | 'quota-429'
    | 'non-quota-no-retry-429'
    | 'long-retry-after-429'
    | 'outside-jitter-retry-after-429'
    | 'redirect-302'
    | 'transient-429-once'
    | 'setup-1011-once'
    | 'preview-response-failed-quota';
  let mode: Mode = 'accept';
  let upgradeAttempts = 0;
  const handshakeLocales: (string | undefined)[] = [];
  const callLocale = 'fr';
  const peers: WebSocket[] = [];
  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (socket) => {
    peers.push(socket);
    if (mode === 'setup-1011-once') {
      mode = 'accept';
      socket.once('message', () => {
        socket.close(1011, 'WebSocket passthrough error');
      });
      return;
    }
    socket.on('message', (bytes) => {
      const e = JSON.parse(bytes.toString());
      if (e.type === 'session.update') {
        socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
      } else if (e.type === 'response.create' && mode === 'preview-response-failed-quota') {
        socket.send(
          JSON.stringify({
            type: 'response.done',
            response: {
              status: 'failed',
              status_details: {
                error: { code: 'billing_hard_limit_reached', message: 'Request rejected' },
              },
            },
          }),
        );
      }
    });
  });

  const httpServer = createServer();
  httpServer.on('upgrade', (req, socket, head) => {
    upgradeAttempts += 1;
    handshakeLocales.push(req.headers['accept-language']);
    if (mode === 'quota-429') {
      const body = Buffer.from(quotaBody, 'utf8');
      socket.write(
        'HTTP/1.1 429 Too Many Requests\r\n' +
          'Content-Type: application/json\r\n' +
          'x-should-retry: false\r\n' +
          `Content-Length: ${body.length}\r\n` +
          'Connection: close\r\n\r\n',
      );
      socket.end(body);
      return;
    }
    if (mode === 'non-quota-no-retry-429') {
      const body = Buffer.from('{"error":{"message":"hard limit","code":"rate_cap"}}', 'utf8');
      socket.write(
        'HTTP/1.1 429 Too Many Requests\r\n' +
          'Content-Type: application/json\r\n' +
          'x-should-retry: false\r\n' +
          `Content-Length: ${body.length}\r\n` +
          'Connection: close\r\n\r\n',
      );
      socket.end(body);
      return;
    }
    if (mode === 'long-retry-after-429' || mode === 'outside-jitter-retry-after-429') {
      const body = Buffer.from('{"error":{"message":"Rate limit exceeded"}}', 'utf8');
      socket.write(
        'HTTP/1.1 429 Too Many Requests\r\n' +
          'Content-Type: application/json\r\n' +
          `Retry-After: ${mode === 'long-retry-after-429' ? 30 : 2}\r\n` +
          `Content-Length: ${body.length}\r\n` +
          'Connection: close\r\n\r\n',
      );
      socket.end(body);
      return;
    }
    if (mode === 'redirect-302') {
      socket.write(
        'HTTP/1.1 302 Found\r\n' +
          'Location: https://example.com/realtime\r\n' +
          'Content-Length: 0\r\n' +
          'Connection: close\r\n\r\n',
      );
      socket.end();
      return;
    }
    if (mode === 'transient-429-once') {
      mode = 'accept';
      const body = Buffer.from('{"error":{"message":"Rate limit exceeded, please retry"}}', 'utf8');
      socket.write(
        'HTTP/1.1 429 Too Many Requests\r\n' +
          'Content-Type: application/json\r\n' +
          `Content-Length: ${body.length}\r\n` +
          'Connection: close\r\n\r\n',
      );
      socket.end(body);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('listener');

  const emit = vi.fn();
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const dialogue = {
    start: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    nativeContext: () => ({ companionName: 'Cindy', identity: '', locale: callLocale }),
    beginNativeTurn: vi.fn(),
    nativeTurn: vi.fn(() => true),
    nativeHandoff: vi.fn(async () => true),
    nativeInterrupt: vi.fn(),
  };
  const createProvider = vi.fn(async (): Promise<never> => {
    throw new Error('no asr');
  });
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
      diagnostics: { provider: 'xd', requestedModel: 'cindy/realtime-pro', credentialSource: 'gateway' },
    }),
    realtimeDialRetryDelaysMs: [0],
    realtimeReconnectDelaysMs: [0, 0, 0],
    createProvider,
    connection: vi.fn((): never => {
      throw new Error('no tts');
    }),
    fetch: vi.fn(),
    emit,
    log,
  });
  cleanups.push(async () => {
    service.stopPreview(1);
    await service.end(1);
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });
  const baseSelection = {
    mode: 'realtime' as const,
    providerId: 'xd',
    modelId: 'cindy/realtime-pro',
    protocol: 'openai-realtime' as const,
    voice: 'longanqian_v3.1',
    botId: 'buddy',
    sessionId: 'canonical',
  };

  mode = 'quota-429';
  upgradeAttempts = 0;
  await expect(service.start(1, { ...baseSelection, callId: 'quota-dial' })).rejects.toThrow(
    'quota_exceeded',
  );
  expect(upgradeAttempts).toBe(1);
  expect(emit).toHaveBeenCalledWith(
    1,
    expect.objectContaining({ callId: 'quota-dial', event: { type: 'error', text: 'quota' } }),
  );
  expect(log.warn).toHaveBeenCalledWith(
    'realtime session disconnected',
    expect.objectContaining({
      reason: 'quota_exceeded',
      stage: 'websocket_handshake',
      httpStatus: 429,
      errorType: 'budget_exceeded',
      errorCode: '429',
      quotaExceeded: true,
      shouldRetry: false,
      recoverable: false,
    }),
  );
  expect(JSON.stringify(log.warn.mock.calls)).not.toContain('secret-tenant-token');
  expect(hasVoiceConversationLease()).toBe(false);

  upgradeAttempts = 0;
  await expect(
    service.startPreview(1, { ...baseSelection, previewId: 'quota-preview', text: 'Hi' }),
  ).rejects.toSatisfy((err: unknown) => err instanceof SpeechError && err.code === 'quota');
  expect(upgradeAttempts).toBe(1);

  mode = 'preview-response-failed-quota';
  await expect(
    service.startPreview(1, { ...baseSelection, previewId: 'quota-done-preview', text: 'Hi' }),
  ).rejects.toSatisfy((err: unknown) => err instanceof SpeechError && err.code === 'quota');

  for (const [refusalMode, callId] of [
    ['non-quota-no-retry-429', 'no-retry-dial'],
    ['long-retry-after-429', 'long-retry-after-dial'],
    ['outside-jitter-retry-after-429', 'outside-jitter-retry-after-dial'],
    ['redirect-302', 'redirect-302-dial'],
  ] as const) {
    emit.mockClear();
    mode = refusalMode;
    upgradeAttempts = 0;
    await expect(service.start(1, { ...baseSelection, callId })).rejects.toThrow(
      'realtime_unavailable',
    );
    expect(upgradeAttempts).toBe(1);
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ callId, event: { type: 'error', text: '' } }),
    );
  }

  emit.mockClear();
  mode = 'transient-429-once';
  upgradeAttempts = 0;
  await service.start(1, { ...baseSelection, callId: 'transient-429-call' });
  expect(upgradeAttempts).toBe(2);
  expect(handshakeLocales.slice(-2)).toEqual([callLocale, callLocale]);
  expect(emit).not.toHaveBeenCalledWith(
    1,
    expect.objectContaining({ event: expect.objectContaining({ type: 'error' }) }),
  );
  await service.end(1, 'transient-429-call');

  emit.mockClear();
  log.warn.mockClear();
  mode = 'setup-1011-once';
  upgradeAttempts = 0;
  await service.start(1, { ...baseSelection, callId: 'nova-1011-call' });
  expect(upgradeAttempts).toBe(2);
  expect(handshakeLocales.slice(-2)).toEqual([callLocale, callLocale]);
  expect(emit).not.toHaveBeenCalledWith(
    1,
    expect.objectContaining({ event: expect.objectContaining({ type: 'error' }) }),
  );
  expect(log.warn).toHaveBeenCalledWith(
    'realtime session disconnected',
    expect.objectContaining({
      stage: 'session_setup',
      reason: 'socket_close',
      closeCode: 1011,
      closeReasonToken: 'websocket_passthrough_error',
      recoverable: true,
    }),
  );

  emit.mockClear();
  mode = 'quota-429';
  upgradeAttempts = 0;
  peers.at(-1)!.close(1001);
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ callId: 'nova-1011-call', event: { type: 'error', text: 'quota' } }),
    ),
  );
  expect(upgradeAttempts).toBe(1);
  expect(emit.mock.calls.filter(([, e]) => e.event.type === 'realtime-reconnecting')).toHaveLength(1);
  await service.end(1, 'nova-1011-call');

  emit.mockClear();
  mode = 'accept';
  await service.start(1, { ...baseSelection, callId: 'standby-quota-call' });
  await service.setInputMuted(1, 'standby-quota-call', true);
  peers.at(-1)!.close(1001);
  await vi.waitFor(() =>
    expect(log.info).toHaveBeenCalledWith(
      'realtime muted standby entered',
      expect.objectContaining({ callId: 'standby-quota-call' }),
    ),
  );
  emit.mockClear();
  mode = 'quota-429';
  upgradeAttempts = 0;
  await expect(service.setInputMuted(1, 'standby-quota-call', false)).rejects.toThrow('input_ended');
  expect(upgradeAttempts).toBe(1);
  expect(emit).toHaveBeenCalledWith(
    1,
    expect.objectContaining({ callId: 'standby-quota-call', event: { type: 'error', text: 'quota' } }),
  );
  expect(emit.mock.calls.filter(([, e]) => e.event.type === 'realtime-reconnecting')).toHaveLength(0);
  await service.end(1, 'standby-quota-call');

  for (const code of [1008, 4008]) {
    emit.mockClear();
    mode = 'accept';
    const callId = `non-recoverable-close-${code}`;
    await service.start(1, { ...baseSelection, callId });
    upgradeAttempts = 0;
    peers.at(-1)!.close(code, 'policy closed');
    await vi.waitFor(() =>
      expect(emit).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ callId, event: { type: 'error', text: '' } }),
      ),
    );
    expect(upgradeAttempts).toBe(0);
    expect(emit.mock.calls.filter(([, e]) => e.event.type === 'realtime-reconnecting')).toHaveLength(0);
    await service.end(1, callId);
  }

  emit.mockClear();
  mode = 'accept';
  await service.start(1, { ...baseSelection, callId: 'dictation-standby-quota' });
  await service.suspendForDictation();
  peers.at(-1)!.close(1001);
  await vi.waitFor(() =>
    expect(log.info).toHaveBeenCalledWith(
      'realtime muted standby entered',
      expect.objectContaining({ callId: 'dictation-standby-quota' }),
    ),
  );
  emit.mockClear();
  createProvider.mockClear();
  mode = 'quota-429';
  upgradeAttempts = 0;
  await service.resumeFromDictation();
  expect(upgradeAttempts).toBe(1);
  expect(createProvider).not.toHaveBeenCalled();
  expect(emit).toHaveBeenCalledWith(
    1,
    expect.objectContaining({
      callId: 'dictation-standby-quota',
      event: { type: 'error', text: 'quota' },
    }),
  );
  expect(emit).not.toHaveBeenCalledWith(
    1,
    expect.objectContaining({
      callId: 'dictation-standby-quota',
      event: { type: 'dictation-suspended', suspended: false },
    }),
  );
  await service.end(1, 'dictation-standby-quota');

  emit.mockClear();
  mode = 'accept';
  let holdReconnect!: () => void;
  let releaseReconnect!: () => void;
  let holdNextUpgrade = false;
  httpServer.prependListener('upgrade', (req, socket, head) => {
    if (!holdNextUpgrade) return;
    holdNextUpgrade = false;
    req.url = '/held';
    holdReconnect();
    new Promise<void>((resolve) => {
      releaseReconnect = resolve;
    }).then(() => {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });
  });
  await service.start(1, { ...baseSelection, callId: 'dictation-reconnecting' });
  const origUpgradeListeners = httpServer.listeners('upgrade');
  const waitingForHold = new Promise<void>((resolve) => {
    holdReconnect = resolve;
  });
  holdNextUpgrade = true;
  const defaultUpgrade = origUpgradeListeners[1] as (...args: any[]) => void;
  httpServer.off('upgrade', defaultUpgrade);
  httpServer.on('upgrade', (req, socket, head) => {
    if (req.url === '/held') return;
    defaultUpgrade(req, socket, head);
  });
  peers.at(-1)!.close(1001);
  await waitingForHold;
  await service.suspendForDictation();
  emit.mockClear();
  await service.resumeFromDictation();
  expect(emit).toHaveBeenCalledWith(
    1,
    expect.objectContaining({
      callId: 'dictation-reconnecting',
      event: { type: 'dictation-suspended', suspended: false },
    }),
  );
  releaseReconnect();
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        callId: 'dictation-reconnecting',
        event: { type: 'realtime-reconnected' },
      }),
    ),
  );
  await service.end(1, 'dictation-reconnecting');
});

it('returns false from nativeChatSync while reconnecting and invokes requestChatSync after reconnect', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const sockets: WebSocket[] = [];
  let releaseSecondHandshake!: () => void;
  const secondHandshakeGate = new Promise<void>((resolve) => {
    releaseSecondHandshake = resolve;
  });
  let secondHandshakeArrived!: () => void;
  const waitForSecondHandshake = new Promise<void>((resolve) => {
    secondHandshakeArrived = resolve;
  });
  server.on('connection', (socket) => {
    const connIdx = sockets.length;
    sockets.push(socket);
    socket.on('message', (bytes) => {
      const e = JSON.parse(bytes.toString());
      if (e.type === 'session.update') {
        if (connIdx === 1) {
          secondHandshakeArrived();
          void secondHandshakeGate.then(() => {
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
            }
          });
        } else {
          socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
        }
      }
    });
  });

  let capturedChatSync: ((update: { messages: Array<{ role: 'user'; text: string }>; state: null }) => unknown) | undefined;
  const requestChatSync = vi.fn();
  const dialogue = {
    start: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    nativeContext: () => 'Cindy',
    nativeReconnectContext: () => 'Cindy',
    beginNativeTurn: vi.fn(),
    nativeTurn: vi.fn(() => true),
    nativeHandoff: vi.fn(async () => true),
    nativeInterrupt: vi.fn(),
    requestChatSync,
  };
  const emit = vi.fn();
  const service = new VoiceConversationService({
    owner: () => 'owner-a',
    hasDictation: () => false,
    assertCompanion: async () => {},
    models: () => [],
    createDialogue: (_sel, _emit, _res, _prog, _loc, nativeChatSync) => {
      capturedChatSync = nativeChatSync as typeof capturedChatSync;
      return dialogue as unknown as CompanionCallDialogue;
    },
    realtimeConnection: () => ({
      protocol: 'openai-realtime',
      url: `ws://127.0.0.1:${port}`,
      headers: {},
    }),
    realtimeReconnectDelaysMs: [20],
    createProvider: vi.fn(async () => {
      throw new Error('no sidecar');
    }),
    connection: vi.fn((): never => {
      throw new Error('TTS must not start');
    }),
    fetch: vi.fn(),
    emit,
  });
  cleanups.push(async () => {
    await service.end(1);
    for (const s of server.clients) s.terminate();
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
    callId: 'sync-receipt-call',
  });
  expect(capturedChatSync?.({ messages: [{ role: 'user', text: 'online' }], state: null })).toBe(true);

  sockets[0]!.close(1001);
  await waitForSecondHandshake;
  expect(capturedChatSync?.({ messages: [{ role: 'user', text: 'mid-reconnect' }], state: null })).toBe(false);
  releaseSecondHandshake();
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        callId: 'sync-receipt-call',
        event: { type: 'realtime-reconnected' },
      }),
    ),
  );
  expect(requestChatSync).toHaveBeenCalledTimes(2);
});

it('ends a DashScope gateway call cleanly on native idle timeout and drops late audio after service.end', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  const peers: WebSocket[] = [];
  const received: any[] = [];
  server.on('connection', (socket) => {
    peers.push(socket);
    socket.on('message', (bytes) => {
      const e = JSON.parse(bytes.toString());
      received.push(e);
      if (e.type === 'session.update') {
        socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
      }
    });
  });

  const dialogue = {
    start: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    nativeContext: () => ({ companionName: 'Cindy', locale: 'zh-CN', identity: 'Cindy' }),
    nativeReconnectContext: () => ({ companionName: 'Cindy', locale: 'zh-CN', identity: 'Cindy' }),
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
    createDialogue: () => dialogue as unknown as CompanionCallDialogue,
    realtimeConnection: () => ({
      protocol: 'qwen-audio-realtime',
      gatewayNative: true,
      url: `ws://127.0.0.1:${address.port}`,
      headers: {},
      diagnostics: { provider: 'xd', requestedModel: CINDY_REALTIME_MODEL_ID, credentialSource: 'gateway' },
    }),
    createProvider: vi.fn(async (): Promise<never> => {
      throw new Error('no sidecar');
    }),
    connection: vi.fn((): never => {
      throw new Error('no tts');
    }),
    fetch: vi.fn(),
    emit,
  });
  cleanups.push(async () => {
    await service.end(1);
    for (const s of server.clients) s.terminate();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const selection = {
    mode: 'realtime' as const,
    providerId: 'xd',
    modelId: 'cindy/realtime',
    protocol: 'openai-realtime' as const,
    voice: 'Cherry',
    botId: 'buddy',
    sessionId: 'canonical',
    callId: 'dashscope-idle-call',
  };
  await service.start(1, selection, { locale: 'zh-CN' });
  peers[0]!.send(
    JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', code: 'response_idle_timeout' },
    }),
  );
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        callId: 'dashscope-idle-call',
        event: { type: 'ended' },
      }),
    ),
  );
  expect(emit).toHaveBeenCalledWith(
    1,
    expect.objectContaining({
      callId: 'dashscope-idle-call',
      event: { type: 'realtime-idle-ended' },
    }),
  );
  expect(hasVoiceConversationLease()).toBe(false);

  await service.start(1, { ...selection, callId: 'dashscope-hangup-call' }, { locale: 'zh-CN' });
  const peerClose = once(peers[1]!, 'close');
  const beforeEndAppends = received.filter((e) => e.type === 'input_audio_buffer.append').length;
  const ending = service.end(1, 'dashscope-hangup-call');
  expect(() => service.audio(1, 'dashscope-hangup-call', new ArrayBuffer(640), undefined, 0)).toThrow(
    'call_ended',
  );
  await ending;
  await expect(peerClose).resolves.toEqual([1000, expect.any(Buffer)]);
  expect(received.filter((e) => e.type === 'input_audio_buffer.append').length).toBe(beforeEndAppends);
});

it.each([
  { rejection: 'compat-1011', native: false, recovery: true, closeCode: 1011 },
  { rejection: 'native-1007', native: true, recovery: true, closeCode: 1007 },
  { rejection: 'native-1011', native: true, recovery: true, closeCode: 1011 },
  { rejection: 'native-error', native: true, recovery: false, reason: 'dial_rate_limit' },
  { rejection: 'http-429', native: false, recovery: false, httpStatus: 429 },
])('bounds Qwen startup retries ($rejection)', async ({ rejection, native, recovery, ...diagnostics }) => {
  let setupCount = 0;
  const f = await fixture(
    native ? 'qwen-audio-realtime' : 'openai-realtime',
    rejection === 'http-429' ? 429 : undefined,
    (socket, update) => {
      if (++setupCount === 3 && recovery) {
        socket.send(JSON.stringify({ type: 'session.updated', session: update.session }));
      } else if (rejection === 'native-error') {
        socket.send(
          JSON.stringify({
            type: 'error',
            error: { code: 'rate_limit_exceeded', type: 'invalid_request_error' },
          }),
        );
      } else if (rejection === 'native-1007') {
        socket.close(1007, 'Allocated quota exceeded');
      } else {
        socket.close(1011, native ? '' : 'WebSocket passthrough error');
      }
    },
  );
  const selection = { ...f.selection, providerId: 'xd', modelId: CINDY_REALTIME_MODEL_ID };
  vi.spyOn(f.deps, 'realtimeConnection').mockReturnValue({
    ...f.deps.realtimeConnection(),
    ...(native ? { gatewayNative: true } : {}),
    diagnostics: { provider: 'xd', credentialSource: 'gateway', requestedModel: selection.modelId },
  });
  const retries = new EventEmitter();
  f.deps.log.warn.mockImplementation((message: string, fields: object) => {
    if (message === 'realtime initial dial failed, retrying') retries.emit('scheduled', fields);
  });
  const random = vi.spyOn(Math, 'random');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const firstRetry = once(retries, 'scheduled');
    const call = f.service.start(1, selection).catch((error: unknown) => error);
    random.mockReturnValue(0);
    expect(await firstRetry).toEqual([
      expect.objectContaining({
        ...diagnostics,
        attempt: 1,
        delayMs: 500,
        requestedModel: selection.modelId,
        dialRateLimited: true,
        maxAttempts: 3,
      }),
    ]);
    await vi.advanceTimersByTimeAsync(499);
    expect(f.handshakeLocales).toHaveLength(1);
    const secondRetry = once(retries, 'scheduled');
    random.mockReturnValue(0.9999);
    await vi.advanceTimersByTimeAsync(1);
    expect(await secondRetry).toEqual([
      expect.objectContaining({
        ...diagnostics,
        attempt: 2,
        delayMs: 1_500,
        requestedModel: selection.modelId,
      }),
    ]);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(f.handshakeLocales).toHaveLength(2);
    expect(f.deps.emit).not.toHaveBeenCalledWith(
      1,
      expect.objectContaining({ event: expect.objectContaining({ type: 'error' }) }),
    );
    await vi.advanceTimersByTimeAsync(1);
    if (recovery) {
      expect(await call).toEqual({ callId: selection.callId });
      expect(f.deps.emit).not.toHaveBeenCalledWith(
        1,
        expect.objectContaining({ event: expect.objectContaining({ type: 'error' }) }),
      );
    } else {
      expect(await call).toEqual(new Error('realtime_unavailable'));
      expect(f.deps.emit.mock.calls.map(([, event]) => event.event)).toEqual([
        { type: 'error', text: '' },
        { type: 'ended' },
      ]);
    }
    expect(f.handshakeLocales).toHaveLength(3);
    expect(f.received.map((e) => e.type)).toEqual(
      rejection === 'http-429' ? [] : Array(3).fill('session.update'),
    );
  } finally {
    random.mockRestore();
    vi.useRealTimers();
  }
});

it('buffers and replays spoken PCM across seamless reconnect, skips silence, and signals audio loss on overflow', async () => {
  const makeTonePcm = (bytes: number, amplitude = 2_000): ArrayBuffer => {
    const samples = new Int16Array(bytes / 2);
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] = i % 2 === 0 ? amplitude : -amplitude;
    }
    return samples.buffer;
  };

  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  const peers: WebSocket[] = [];
  const socketAppends: number[][] = [];
  let holdSessionUpdate: (() => void) | null = null;
  const sessionUpdateGate: { release?: () => void } = {};
  server.on('connection', (socket) => {
    const idx = peers.length;
    peers.push(socket);
    socketAppends.push([]);
    socket.on('message', (bytes) => {
      const e = JSON.parse(bytes.toString());
      if (e.type === 'session.update') {
        const reply = () =>
          socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
        if (holdSessionUpdate) {
          const notify = holdSessionUpdate;
          holdSessionUpdate = null;
          sessionUpdateGate.release = reply;
          notify();
        } else {
          reply();
        }
      } else if (e.type === 'input_audio_buffer.append') {
        socketAppends[idx]!.push(Buffer.from(e.audio, 'base64').byteLength);
      }
    });
  });

  const emit = vi.fn();
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const dialogue = {
    start: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    nativeContext: () => ({ companionName: 'Cindy', identity: '', locale: 'zh-CN' }),
    nativeReconnectContext: () => ({ companionName: 'Cindy', identity: '', locale: 'zh-CN' }),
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
    log,
    createDialogue: () => dialogue as unknown as CompanionCallDialogue,
    realtimeConnection: () => ({
      protocol: 'qwen-audio-realtime',
      gatewayNative: true,
      url: `ws://127.0.0.1:${address.port}`,
      headers: {},
      diagnostics: { provider: 'xd', requestedModel: CINDY_REALTIME_MODEL_ID, credentialSource: 'gateway' },
    }),
    realtimeReconnectDelaysMs: [10, 10],
    createProvider: vi.fn(async (): Promise<never> => {
      throw new Error('no sidecar');
    }),
    connection: vi.fn((): never => {
      throw new Error('no tts');
    }),
    fetch: vi.fn(),
    emit,
  });
  cleanups.push(async () => {
    await service.end(1);
    for (const s of server.clients) s.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const selection = {
    mode: 'realtime' as const,
    providerId: 'xd',
    modelId: CINDY_REALTIME_MODEL_ID,
    protocol: 'openai-realtime' as const,
    voice: 'Cherry',
    botId: 'buddy',
    sessionId: 'canonical',
    callId: 'buffer-replay-call',
  };
  await service.start(1, selection);

  const preDisconnectSpeech = makeTonePcm(1_280);
  peers[0]!.send(JSON.stringify({ type: 'input_audio_buffer.speech_started', item_id: 'u_mid' }));
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ event: { type: 'realtime-input-start', itemId: 'u_mid' } }),
    ),
  );
  service.audio(1, 'buffer-replay-call', preDisconnectSpeech, undefined, 0);

  const reconnectDialed1 = new Promise<void>((resolve) => {
    holdSessionUpdate = resolve;
  });
  peers[0]!.close(1001, 'Going away');
  await reconnectDialed1;
  service.audio(1, 'buffer-replay-call', makeTonePcm(1_280), undefined, 0);
  service.audio(1, 'buffer-replay-call', makeTonePcm(1_280), undefined, 0);
  sessionUpdateGate.release?.();

  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ event: { type: 'realtime-reconnected' } }),
    ),
  );
  await vi.waitFor(() => expect(socketAppends[1]).toEqual([1_280, 1_280, 1_280]));
  expect(emit).not.toHaveBeenCalledWith(
    1,
    expect.objectContaining({ event: { type: 'realtime-reconnect-audio-lost' } }),
  );

  peers[1]!.send(JSON.stringify({ type: 'response.created', response: { id: 'resp_after_replay' } }));
  peers[1]!.send(
    JSON.stringify({ type: 'response.done', response: { id: 'resp_after_replay', status: 'completed' } }),
  );
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ event: { type: 'realtime-thinking' } }),
    ),
  );
  service.audio(1, 'buffer-replay-call', makeTonePcm(1_280), undefined, 0);
  service.audio(1, 'buffer-replay-call', new ArrayBuffer(36_000), undefined, 0);

  emit.mockClear();
  const reconnectDialed2 = new Promise<void>((resolve) => {
    holdSessionUpdate = resolve;
  });
  peers[1]!.close(1001);
  await reconnectDialed2;
  service.audio(1, 'buffer-replay-call', new ArrayBuffer(1_280), undefined, 0);
  service.audio(1, 'buffer-replay-call', new ArrayBuffer(1_280), undefined, 0);
  sessionUpdateGate.release?.();

  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ event: { type: 'realtime-reconnected' } }),
    ),
  );
  expect(socketAppends[2]).toEqual([]);
  expect(emit).not.toHaveBeenCalledWith(
    1,
    expect.objectContaining({ event: { type: 'realtime-reconnect-audio-lost' } }),
  );

  emit.mockClear();
  const reconnectDialed3 = new Promise<void>((resolve) => {
    holdSessionUpdate = resolve;
  });
  peers[2]!.close(1001);
  await reconnectDialed3;
  const bigChunk = makeTonePcm(128_000);
  for (let i = 0; i < 4; i += 1) {
    service.audio(1, 'buffer-replay-call', bigChunk, undefined, 0);
  }
  sessionUpdateGate.release?.();

  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ event: { type: 'realtime-reconnect-audio-lost' } }),
    ),
  );
  expect(socketAppends[3]).toEqual([]);
  expect(log.warn).toHaveBeenCalledWith(
    'realtime reconnect audio lost',
    expect.objectContaining({ callId: 'buffer-replay-call', reason: 'buffer_overflow' }),
  );

  emit.mockClear();
  const reconnectDialed4 = new Promise<void>((resolve) => {
    holdSessionUpdate = resolve;
  });
  peers[3]!.close(1001);
  await reconnectDialed4;
  service.audio(1, 'buffer-replay-call', makeTonePcm(1_280), undefined, 0);
  await service.setInputMuted(1, 'buffer-replay-call', true);
  sessionUpdateGate.release?.();

  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ event: { type: 'realtime-reconnected' } }),
    ),
  );
  expect(socketAppends[4]).toEqual([]);
  expect(emit).not.toHaveBeenCalledWith(
    1,
    expect.objectContaining({ event: { type: 'realtime-reconnect-audio-lost' } }),
  );
});

it('replays only the reconnect window into an already started subtitle sidecar', async () => {
  const tone = (bytes: number, amplitude: number): ArrayBuffer => {
    const samples = new Int16Array(bytes / 2);
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] = i % 2 === 0 ? amplitude : -amplitude;
    }
    return samples.buffer;
  };
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  const peers: WebSocket[] = [];
  const socketAppends: number[][] = [];
  let holdSessionUpdate: (() => void) | null = null;
  const sessionUpdateGate: { release?: () => void } = {};
  server.on('connection', (socket) => {
    const idx = peers.length;
    peers.push(socket);
    socketAppends.push([]);
    socket.on('message', (bytes) => {
      const e = JSON.parse(bytes.toString());
      if (e.type === 'session.update') {
        const reply = () =>
          socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
        if (holdSessionUpdate) {
          const notify = holdSessionUpdate;
          holdSessionUpdate = null;
          sessionUpdateGate.release = reply;
          notify();
        } else {
          reply();
        }
      } else if (e.type === 'input_audio_buffer.append') {
        socketAppends[idx]!.push(Buffer.from(e.audio, 'base64').byteLength);
      }
    });
  });
  const emit = vi.fn();
  const appendAudio = vi.fn();
  const provider = {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
    appendAudio,
    flushAudio: vi.fn(async () => {}),
    onSegment: vi.fn(),
    onEvent: vi.fn(),
  };
  const dialogue = {
    start: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    nativeContext: () => ({ companionName: 'Cindy', identity: '', locale: 'zh-CN' }),
    nativeReconnectContext: () => ({ companionName: 'Cindy', identity: '', locale: 'zh-CN' }),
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
      url: 'ws://127.0.0.1:' + address.port,
      headers: {},
    }),
    realtimeReconnectDelaysMs: [10],
    createProvider: vi.fn(async () => provider as any),
    connection: vi.fn((): never => {
      throw new Error('no tts');
    }),
    fetch: vi.fn(),
    emit,
  });
  cleanups.push(async () => {
    await service.end(1);
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await service.start(1, {
    mode: 'realtime',
    providerId: 'xd',
    modelId: 'cindy/realtime',
    protocol: 'openai-realtime',
    voice: 'marin',
    botId: 'buddy',
    sessionId: 'canonical',
    callId: 'sidecar-replay-call',
  });
  await vi.waitFor(() => expect(provider.start).toHaveBeenCalled());
  peers[0]!.send(JSON.stringify({ type: 'input_audio_buffer.speech_started', item_id: 'u_1' }));
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ event: { type: 'realtime-input-start', itemId: 'u_1' } }),
    ),
  );
  service.audio(1, 'sidecar-replay-call', tone(1_280, 1_000), undefined, 0);
  await vi.waitFor(() => expect(appendAudio).toHaveBeenCalledTimes(1));

  const reconnectDialed = new Promise<void>((resolve) => {
    holdSessionUpdate = resolve;
  });
  peers[0]!.close(1001, 'Going away');
  await reconnectDialed;
  service.audio(1, 'sidecar-replay-call', tone(1_280, 2_000), undefined, 0);
  service.audio(1, 'sidecar-replay-call', tone(1_280, 2_000), undefined, 0);
  sessionUpdateGate.release?.();

  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ event: { type: 'realtime-reconnected' } }),
    ),
  );
  await vi.waitFor(() => expect(appendAudio).toHaveBeenCalledTimes(3));
  expect(
    appendAudio.mock.calls.map((call) => new Int16Array(call[0])[0]),
  ).toEqual([1_000, 2_000, 2_000]);
  expect(socketAppends[1]).toHaveLength(3);
});

it.each([false, true])('keeps subtitle audio in capture order with a delayed sidecar (replace buffer: %s)', async (replaceBuffer) => {
  const tone = (bytes: number, amplitude: number): ArrayBuffer => {
    const samples = new Int16Array(bytes / 2);
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] = i % 2 === 0 ? amplitude : -amplitude;
    }
    return samples.buffer;
  };
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  const peers: WebSocket[] = [];
  let holdSessionUpdate: (() => void) | null = null;
  const sessionUpdateGate: { release?: () => void } = {};
  server.on('connection', (socket) => {
    peers.push(socket);
    socket.on('message', (bytes) => {
      const e = JSON.parse(bytes.toString());
      if (e.type !== 'session.update') return;
      const reply = () =>
        socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
      if (holdSessionUpdate) {
        const notify = holdSessionUpdate;
        holdSessionUpdate = null;
        sessionUpdateGate.release = reply;
        notify();
      } else {
        reply();
      }
    });
  });
  let releaseStart: () => void = () => undefined;
  const startGate = new Promise<void>((resolve) => {
    releaseStart = resolve;
  });
  const emit = vi.fn();
  const appendAudio = vi.fn();
  const provider = {
    start: vi.fn(() => startGate),
    stop: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
    appendAudio,
    flushAudio: vi.fn(async () => {}),
    onSegment: vi.fn(),
    onEvent: vi.fn(),
  };
  const dialogue = {
    start: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    nativeContext: () => ({ companionName: 'Cindy', identity: '', locale: 'zh-CN' }),
    nativeReconnectContext: () => ({ companionName: 'Cindy', identity: '', locale: 'zh-CN' }),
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
      url: 'ws://127.0.0.1:' + address.port,
      headers: {},
    }),
    realtimeReconnectDelaysMs: [10],
    createProvider: vi.fn(async () => provider as any),
    connection: vi.fn((): never => {
      throw new Error('no tts');
    }),
    fetch: vi.fn(),
    emit,
  });
  cleanups.push(async () => {
    releaseStart();
    await service.end(1);
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await service.start(1, {
    mode: 'realtime',
    providerId: 'xd',
    modelId: 'cindy/realtime',
    protocol: 'openai-realtime',
    voice: 'marin',
    botId: 'buddy',
    sessionId: 'canonical',
    callId: 'sidecar-wait-call',
  });
  await vi.waitFor(() => expect(provider.start).toHaveBeenCalled());
  peers[0]!.send(JSON.stringify({ type: 'input_audio_buffer.speech_started', item_id: 'u_1' }));
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ event: { type: 'realtime-input-start', itemId: 'u_1' } }),
    ),
  );
  service.audio(1, 'sidecar-wait-call', tone(1_280, 1_000), undefined, 0);
  const reconnectDialed = new Promise<void>((resolve) => {
    holdSessionUpdate = resolve;
  });
  peers[0]!.close(1001, 'Going away');
  await reconnectDialed;
  let inputGeneration = 0;
  if (replaceBuffer) {
    await service.setInputMuted(1, 'sidecar-wait-call', true);
    ({ inputGeneration } = await service.setInputMuted(1, 'sidecar-wait-call', false));
  }
  service.audio(1, 'sidecar-wait-call', tone(200_000, 2_000), undefined, inputGeneration);
  sessionUpdateGate.release?.();
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ event: { type: 'realtime-reconnected' } }),
    ),
  );
  service.audio(1, 'sidecar-wait-call', tone(1_280, 3_000), undefined, inputGeneration);
  expect(appendAudio).toHaveBeenCalledTimes(1);
  releaseStart();
  await vi.waitFor(() => expect(appendAudio).toHaveBeenCalledTimes(3));
  expect(appendAudio.mock.calls[1]![0].byteLength).toBe(200_000);
  expect(appendAudio.mock.calls.map(([pcm]) => new Int16Array(pcm)[0])).toEqual([
    1_000, 2_000, 3_000,
  ]);
});

it.each([false, true])('keeps a replayed turn across a second disconnect (speech started: %s)', async (speechStarted) => {
  const tone = (bytes: number, amplitude: number): ArrayBuffer => {
    const samples = new Int16Array(bytes / 2);
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] = i % 2 === 0 ? amplitude : -amplitude;
    }
    return samples.buffer;
  };
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  const peers: WebSocket[] = [];
  const sessionInstructions: string[] = [];
  const socketAppends: number[][] = [];
  server.on('connection', (socket) => {
    const idx = peers.length;
    peers.push(socket);
    socketAppends.push([]);
    socket.on('message', (bytes) => {
      const e = JSON.parse(bytes.toString());
      if (e.type === 'session.update') {
        sessionInstructions[idx] = String(e.session?.instructions ?? '');
        socket.send(JSON.stringify({ type: 'session.updated', session: e.session }));
      } else if (e.type === 'input_audio_buffer.append') {
        socketAppends[idx]!.push(Buffer.from(e.audio, 'base64').byteLength);
      }
    });
  });

  const dispatchedHandoffs: Array<{ inputId: string; original: string }> = [];
  const context = new VoiceCallContext({
    callId: 'reconcile-call',
    identity: '',
    reference: '',
    changed: () => {},
    generate: async () => '',
    handoff: async (input) => {
      dispatchedHandoffs.push({ inputId: input.inputId, original: input.original });
      return true;
    },
  });
  context.recordNativeTurn('u_0', 'user', '先记住这个前置问题', true);
  context.recordNativeTurn('a_0', 'assistant', '记住了', true);

  const dialogue = {
    start: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    nativeContext: (): NativeVoiceCallReference => ({
      companionName: 'Cindy',
      identity: '',
      locale: 'zh-CN',
    }),
    nativeReconnectContext: (options?: { excludeTurnId?: string }): NativeVoiceCallReference => ({
      companionName: 'Cindy',
      identity: '',
      locale: 'zh-CN',
      callResumeTurns: context.record.turns
        .filter((turn) => turn.complete && turn.id !== options?.excludeTurnId)
        .map((turn) => ({ role: turn.role, content: turn.text })),
    }),
    hasCompletedNativeUserTurn: (id: string) =>
      context.record.turns.some((turn) => turn.id === id && turn.role === 'user' && turn.complete),
    beginNativeTurn: (id: string) => context.beginNativeTurn(id),
    nativeTurn: (id: string, role: 'user' | 'assistant', text: string, complete = true) =>
      context.recordNativeTurn(id, role, text, complete),
    nativeHandoff: (id: string, supplement: string, request?: string) =>
      context.handoffNativeTurn(id, supplement, request),
    nativeInterrupt: (id: string) => context.interruptNativeTurn(id),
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
      url: 'ws://127.0.0.1:' + address.port,
      headers: {},
    }),
    realtimeReconnectDelaysMs: [10],
    createProvider: vi.fn(async () => {
      throw new Error('no sidecar');
    }),
    connection: vi.fn((): never => {
      throw new Error('no tts');
    }),
    fetch: vi.fn(),
    emit,
  });
  cleanups.push(async () => {
    await service.end(1);
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  await service.start(1, {
    mode: 'realtime',
    providerId: 'xd',
    modelId: 'cindy/realtime',
    protocol: 'openai-realtime',
    voice: 'marin',
    botId: 'buddy',
    sessionId: 'canonical',
    callId: 'reconcile-call',
  });

  peers[0]!.send(
    JSON.stringify({
      type: 'input_audio_buffer.speech_started',
      item_id: 'u_1',
      audio_start_ms: 0,
    }),
  );
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ event: { type: 'realtime-input-start', itemId: 'u_1' } }),
    ),
  );
  for (const amplitude of [1_500, 2_000, 2_500]) {
    service.audio(1, 'reconcile-call', tone(12_800, amplitude), undefined, 0);
  }
  await vi.waitFor(() => expect(socketAppends[0]).toHaveLength(3));
  peers[0]!.send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped', item_id: 'u_1' }));
  peers[0]!.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'u_1' }));
  peers[0]!.send(
    JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u_1',
      transcript: '帮我查一下今天天气',
    }),
  );
  await vi.waitFor(() =>
    expect(context.record.turns.map((turn) => turn.id)).toEqual(['u_0', 'a_0', 'u_1']),
  );

  peers[0]!.close(1001, 'Going away');
  await vi.waitFor(() =>
    expect(emit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ event: { type: 'realtime-reconnected' } }),
    ),
  );

  expect(sessionInstructions[1]).toContain('先记住这个前置问题');
  expect(sessionInstructions[1]).not.toContain('帮我查一下今天天气');
  await vi.waitFor(() => expect(socketAppends[1]).toEqual(socketAppends[0]));

  if (speechStarted) {
    peers[1]!.send(JSON.stringify({
      type: 'input_audio_buffer.speech_started',
      item_id: 'u_interrupted_replay',
      audio_start_ms: 0,
    }));
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith(1, expect.objectContaining({
      event: { type: 'realtime-input-start', itemId: 'u_interrupted_replay' },
    })));
  }
  peers[1]!.close(1001, 'Going away again');
  await vi.waitFor(() => expect(socketAppends[2]).toEqual(socketAppends[0]));
  expect(sessionInstructions[2]).toContain('先记住这个前置问题');
  expect(sessionInstructions[2]).not.toContain('帮我查一下今天天气');
  const resumedPeer = peers[2]!;

  resumedPeer.send(
    JSON.stringify({
      type: 'input_audio_buffer.speech_started',
      item_id: 'u_2',
      audio_start_ms: 0,
    }),
  );
  resumedPeer.send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped', item_id: 'u_2' }));
  resumedPeer.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'u_2' }));
  resumedPeer.send(
    JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u_2',
      transcript: '帮我查一下今天天气',
    }),
  );
  resumedPeer.send(JSON.stringify({ type: 'response.created', response: { id: 'resp_2' } }));
  resumedPeer.send(
    JSON.stringify({
      type: 'response.function_call_arguments.done',
      response_id: 'resp_2',
      item_id: 'tool_1',
      call_id: 'fc_1',
      name: 'handoff_task',
      arguments: JSON.stringify({ request: '帮我查一下今天天气', supplement: '' }),
    }),
  );
  resumedPeer.send(JSON.stringify({ type: 'response.done', response: { id: 'resp_2', status: 'completed' } }));
  await vi.waitFor(() => expect(dispatchedHandoffs).toHaveLength(1));
  expect(dispatchedHandoffs[0]).toEqual({ inputId: 'u_1', original: '帮我查一下今天天气' });
  expect(context.record.turns.map((turn) => ({ id: turn.id, text: turn.text }))).toEqual([
    { id: 'u_0', text: '先记住这个前置问题' },
    { id: 'a_0', text: '记住了' },
    { id: 'u_1', text: '帮我查一下今天天气' },
  ]);

  resumedPeer.send(
    JSON.stringify({
      type: 'input_audio_buffer.speech_started',
      item_id: 'u_3',
      audio_start_ms: 5_000,
    }),
  );
  resumedPeer.send(
    JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u_3',
      transcript: '顺便看看明天',
    }),
  );
  await vi.waitFor(() =>
    expect(context.record.turns.map((turn) => turn.id)).toEqual(['u_0', 'a_0', 'u_1', 'u_3']),
  );
});
