import { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DL_VOICE_CALL_EVENT_CHANNEL,
  type RemoteVoiceCallPushPayload,
} from '@cindy/device-link';
import {
  CINDY_REALTIME_MODEL_ID,
  CINDY_REALTIME_PRO_MODEL_ID,
  type RealtimeVoiceModel,
  type RealtimeVoiceSelection,
} from '../../../shared/realtimeVoice.js';
import { normalizeVoiceInputSettings } from '../../../shared/voiceInputData.js';
import type { VoiceConversationEvent, VoiceConversationModel } from '../../../shared/voiceConversation.js';
import type { CompanionCallDialogue } from '../dialogue.js';
import { companionVoicePreference, resolveEffectiveVoiceCallConfig } from '../preferences.js';
import { RemoteVoiceCallBridge, resolveRemoteRealtimeSelection } from '../remoteBridge.js';
import { VoiceConversationService } from '../service.js';
import { isVoiceSessionBindingValid } from '../semanticExit.js';

const querySession = vi.hoisted(() => vi.fn());
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({ queryOne: querySession }),
}));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({
  requestExplicitUtilityText: () => { throw new Error('Unexpected utility model request'); },
}));

function gatewayModel(): RealtimeVoiceModel {
  return {
    id: CINDY_REALTIME_MODEL_ID,
    name: 'Cindy Realtime',
    providerId: 'xd',
    providerName: 'Cindy AI',
    protocol: 'openai-realtime',
    protocolLocked: true,
    pickerVisible: true,
    realtimeVoice: {
      voices: [{ id: 'marin', name: 'Marin' }], defaultVoiceId: 'marin',
      tools: { supported: true }, inputTranscription: { supported: false },
    },
  };
}

function fakeDialogue(): CompanionCallDialogue {
  return {
    start: vi.fn(async () => undefined),
    end: vi.fn(async () => undefined),
    nativeContext: () => ({ companionName: 'Cindy', identity: 'Companion' }),
    nativeReconnectContext: () => ({ companionName: 'Cindy', identity: 'Companion' }),
    nativeTranscriptionPrompt: () => '',
    nativeTranscriptionLanguage: () => 'zh',
    beginNativeTurn: vi.fn(),
    nativeTurn: vi.fn(),
    sidecarUserTurn: vi.fn(),
    nativeHandoff: vi.fn(async () => true),
    nativeInterrupt: vi.fn(),
    promote: vi.fn(async () => true),
    submit: vi.fn(async () => true),
  } as unknown as CompanionCallDialogue;
}

describe('RemoteVoiceCallBridge', () => {
  const servers: WebSocketServer[] = [];
  const bridges: RemoteVoiceCallBridge[] = [];

  afterEach(async () => {
    for (const bridge of bridges.splice(0)) {
      bridge.endAll();
    }
    for (const server of servers.splice(0)) {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function startMockRealtimeServer() {
    const server = new WebSocketServer({ port: 0 });
    servers.push(server);
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected port');
    const received: Array<Record<string, unknown>> = [];
    let peer: import('ws').WebSocket | null = null;
    server.on('connection', (ws) => {
      peer = ws;
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data)) as Record<string, unknown>;
        received.push(msg);
        if (msg.type === 'session.update') {
          ws.send(JSON.stringify({ type: 'session.updated' }));
        }
      });
    });
    return {
      url: `ws://127.0.0.1:${addr.port}/v1/realtime?model=${CINDY_REALTIME_MODEL_ID}`,
      received,
      sendToClient: (event: Record<string, unknown>) => peer?.send(JSON.stringify(event)),
    };
  }

  it.each([
    { name: 'verified controller can start realtime in an active provider-share task', allowed: true },
    { name: 'provider-share realtime requires a verified controller even with a request flag', verified: false },
    { name: 'provider-share realtime denies remote Host tasks', row: { remoteHostId: 'host' } },
    { name: 'provider-share realtime denies other-device tasks', row: { agentDeviceId: 'other-device' } },
    { name: 'provider-share realtime denies Orca Worker tasks', row: { orcaRole: 'worker' } },
    { name: 'provider-share realtime denies bot-source tasks', row: { source: 'bot' } },
    { name: 'provider-share realtime denies shared-source tasks', row: { source: 'shared' } },
    { name: 'provider-share realtime denies hidden tasks', row: { hiddenAt: 1 } },
    { name: 'provider-share realtime denies archived tasks', row: { status: 'archived' } },
    { name: 'provider-share realtime denies non-active tasks', row: { status: 'deleted' } },
    { name: 'verified controller cannot start speech synthesis in a provider-share task', mode: 'speech' as const },
  ])('$name', async ({ allowed = false, verified = true, row, mode = 'realtime' }) => {
    querySession.mockResolvedValue({
      status: 'active',
      hiddenAt: null,
      source: 'user',
      agentDeviceId: 'share:provider',
      ...row,
    });
    const assertSession = async (id: string, allowProviderShare?: boolean) => {
      if (!await isVoiceSessionBindingValid(id, allowProviderShare)) throw new Error('invalid_session');
    };
    const assertCompanion = async () => { throw new Error('invalid_companion'); };
    const speechModels = (): VoiceConversationModel[] => [{
      id: 'gpt-4o-mini-tts', name: 'Speech', providerId: 'xd', providerName: 'Cindy AI',
      protocol: 'openai', protocolLocked: true, defaultVoice: 'alloy',
    }];
    const endpoint = allowed ? await startMockRealtimeServer() : undefined;
    const createDialogue = vi.fn<NonNullable<ConstructorParameters<typeof VoiceConversationService>[0]['createDialogue']>>(fakeDialogue);
    const fetchSpeech = vi.fn();
    const service = new VoiceConversationService({
      owner: () => 'owner', hasDictation: () => false, assertSession, assertCompanion,
      models: speechModels, createDialogue, createProvider: vi.fn(), fetch: fetchSpeech, emit: vi.fn(),
      connection: () => ({ baseUrl: 'https://speech.test/v1', headers: {}, protocol: 'openai' }),
      realtimeConnection: () => ({
        url: endpoint?.url ?? 'ws://127.0.0.1:1', headers: {}, protocol: 'openai-realtime',
      }),
    });
    const bridge = new RemoteVoiceCallBridge({
      service, assertSession, assertCompanion, isChangingAccount: () => false, supportsReplyPlayback: true,
      readPreference: () => ({ selection: null, customized: false, sentencePlayback: true }),
      readSettings: () => normalizeVoiceInputSettings({
        voiceCallMode: mode,
        conversationSelection: { providerId: 'xd', modelId: 'gpt-4o-mini-tts', protocol: 'openai', voice: 'alloy' },
      }),
      realtimeModels: () => [gatewayModel()],
      speechModels,
    });
    bridges.push(bridge);
    const invoke = (op: 'probe' | 'start') => bridge.handleInvoke('phone', {
      op, sessionId: 'task', callId: 'call', allowProviderShare: true,
    }, vi.fn(), () => verified);
    if (allowed) {
      await expect(invoke('probe')).resolves.toMatchObject({ available: true, mode: 'realtime' });
      expect(await invoke('probe')).not.toHaveProperty('readAloud');
      await expect(invoke('start')).resolves.toMatchObject({ mode: 'realtime' });
      expect(createDialogue).toHaveBeenCalledOnce();
      expect(createDialogue.mock.calls[0]?.[0]).toMatchObject({ allowProviderShare: true });
      await bridge.handleInvoke('phone', { op: 'end', callId: 'call' }, vi.fn());
      await expect(bridge.handleInvoke('phone', {
        op: 'open-reply', sessionId: 'task', callId: 'read', messageId: 'reply',
      }, vi.fn(), () => verified)).rejects.toThrow('invalid_session');
    } else {
      await expect(invoke('probe')).resolves.toEqual({ available: false, reason: 'invalid_session' });
      await expect(invoke('start')).rejects.toThrow('invalid_session');
      expect(createDialogue).not.toHaveBeenCalled();
    }
    expect(fetchSpeech).not.toHaveBeenCalled();
  });

  it('binds playback-only synthesis to the selected saved reply and controller', async () => {
    let busy = true;
    const readCompletedReply = vi.fn(async (session: string, message: string) =>
      session === 'task' && message === 'earlier' ? 'Earlier answer.' : '');
    const assertSession = async (id: string) => { if (id === 'hidden') throw new Error('invalid_session'); };
    const assertCompanion = async () => { throw new Error('invalid_companion'); };
    const models = (): VoiceConversationModel[] => [{ id: 'gpt-4o-mini-tts', name: 'Speech', providerId: 'xd',
      providerName: 'Cindy AI', protocol: 'openai', protocolLocked: true, defaultVoice: 'alloy' }];
    const fetchSpeech = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([0, 1]), { headers: { 'Content-Type': 'audio/pcm' } }));
    const service = new VoiceConversationService({
      owner: () => 'owner', hasDictation: () => busy, assertSession, assertCompanion, models,
      readCompletedReply, fetch: fetchSpeech, emit: vi.fn(), createProvider: vi.fn(),
      connection: () => ({ baseUrl: 'https://speech.test/v1', headers: {}, protocol: 'openai' }),
    });
    const bridge = new RemoteVoiceCallBridge({
      service, assertSession, assertCompanion, supportsReplyPlayback: true, isChangingAccount: () => false,
      readPreference: () => ({ selection: null, customized: false, sentencePlayback: true }),
      readSettings: () =>
        normalizeVoiceInputSettings({
          voiceCallMode: 'realtime',
          defaultRealtimeSelection: {
            mode: 'realtime',
            providerId: 'byok',
            agent: 'codex',
            modelId: 'removed-realtime',
            protocol: 'openai-realtime',
            voice: 'marin',
          },
        }),
      realtimeModels: () => [
        {
          id: 'other-byok-realtime',
          name: 'Other BYOK Realtime',
          providerId: 'byok',
          providerName: 'BYOK',
          agent: 'codex',
          protocol: 'openai-realtime',
          protocolLocked: true,
        },
      ],
      speechModels: models,
    });
    bridges.push(bridge);
    const push = vi.fn();
    const open = { op: 'open-reply', callId: 'read', sessionId: 'task', messageId: 'earlier' };
    const next = { op: 'read-segment', callId: 'read', index: 0 };
    const probe = { op: 'probe', sessionId: 'task' };
    await expect(bridge.handleInvoke('phone', probe, push)).resolves.toMatchObject({
      available: false, reason: 'busy', readAloud: true,
    });
    await expect(bridge.handleInvoke('phone', open, push)).rejects.toThrow('busy');
    busy = false;
    await expect(bridge.handleInvoke('phone', probe, push)).resolves.toMatchObject({
      available: false, reason: 'model_unavailable', readAloud: true,
    });
    await expect(bridge.handleInvoke('phone', { ...open, sessionId: 'hidden' }, push)).rejects.toThrow();
    expect(readCompletedReply).not.toHaveBeenCalled();
    await expect(bridge.handleInvoke('phone', { ...open, sessionId: 'other' }, push)).rejects.toThrow();
    expect(fetchSpeech).not.toHaveBeenCalled();
    await expect(bridge.handleInvoke('phone', open, push)).resolves.toEqual({ count: 1 });
    await expect(bridge.handleInvoke('other-phone', next, push)).rejects.toThrow();
    expect(fetchSpeech).not.toHaveBeenCalled();
    await bridge.handleInvoke('phone', next, push);
    expect(push).toHaveBeenCalledWith(DL_VOICE_CALL_EVENT_CHANNEL, expect.objectContaining({
      event: expect.objectContaining({ pcmBase64: 'AAE=', done: true }),
    }));
    await expect(bridge.handleInvoke('phone', next, push)).rejects.toThrow();
    expect(fetchSpeech).toHaveBeenCalledTimes(1);
  });

  function previewHarness(fetchSpeech: typeof fetch, models: VoiceConversationModel[] = [{
    id: 'gpt-4o-mini-tts', name: 'Speech', providerId: 'xd', providerName: 'Cindy AI',
    protocol: 'openai', protocolLocked: true, defaultVoice: 'alloy',
  }]) {
    let dictating = false;
    let changing = false;
    const service = new VoiceConversationService({
      owner: () => 'owner', hasDictation: () => dictating, assertSession: vi.fn(), assertCompanion: vi.fn(),
      models: () => models, fetch: fetchSpeech, emit: vi.fn(), createProvider: vi.fn(),
      connection: () => ({ baseUrl: 'https://speech.test/v1', headers: {}, protocol: 'openai' }),
      realtimeConnection: () => { throw new Error('model_unavailable'); },
    });
    const prepareRealtimeGuide = vi.fn(async () => undefined);
    const bridge = new RemoteVoiceCallBridge({
      service, assertCompanion: vi.fn(), assertSession: vi.fn(), isChangingAccount: () => changing,
      supportsReplyPlayback: true, prepareRealtimeGuide,
      readPreference: () => ({ selection: null, customized: false, sentencePlayback: true }),
      readSettings: () => normalizeVoiceInputSettings({}),
      realtimeModels: () => [gatewayModel()], speechModels: () => models,
    });
    bridges.push(bridge);
    const push = vi.fn();
    const preview = (callId: string, voice = 'alloy', device = 'phone') => bridge.handleInvoke(device, {
      op: 'preview-voice', callId, text: 'Hello there.',
      selection: { mode: 'speech', providerId: 'xd', modelId: models[0]!.id, protocol: 'openai', voice, speed: 1.25 },
    }, push);
    return {
      bridge, prepareRealtimeGuide, preview, push, service,
      setDictating: (value: boolean) => { dictating = value; },
      setChanging: (value: boolean) => { changing = value; },
    };
  }

  function hangingSpeech() {
    const signals: AbortSignal[] = [];
    const fetchSpeech = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => {
      const signal = init!.signal!;
      signals.push(signal);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    return { fetchSpeech, signals };
  }

  it('advertises previews and streams the unsaved voice to the requesting controller only', async () => {
    const fetchSpeech = vi.fn<typeof fetch>(async () =>
      new Response(new Uint8Array([0, 1]), { headers: { 'Content-Type': 'audio/pcm' } }));
    const { bridge, preview, push, service } = previewHarness(fetchSpeech);
    await expect(bridge.handleInvoke('phone', { op: 'get-settings' }, push)).resolves.toMatchObject({ voicePreview: true });

    await expect(preview('p1', 'coral')).resolves.toEqual({ ok: true });
    expect(JSON.parse(String(fetchSpeech.mock.calls[0]![1]!.body))).toMatchObject({
      voice: 'coral', speed: 1.25, input: 'Hello there.',
    });
    expect(push.mock.calls.at(-1)).toEqual([DL_VOICE_CALL_EVENT_CHANNEL, {
      callId: 'p1',
      event: expect.objectContaining({ type: 'realtime-audio-chunk', itemId: 'p1', pcmBase64: 'AAE=', done: true }),
    }]);
    expect(service.isBusy()).toBe(false);
    await expect(preview('p2')).resolves.toEqual({ ok: true });
  });

  it('replaces its own preview, refuses other controllers and releases the voice service on end', async () => {
    const { fetchSpeech, signals } = hangingSpeech();
    const { bridge, preview, push, service } = previewHarness(fetchSpeech);
    const first = preview('p1').catch((error: Error) => error);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    await expect(preview('other', 'alloy', 'tablet')).rejects.toThrow('busy');
    await expect(bridge.handleInvoke('phone', {
      op: 'submit-turn', callId: 'p1', inputId: 'i1', text: 'Start a task',
    }, push)).resolves.toBe(false);

    const second = preview('p2').catch((error: Error) => error);
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    expect(signals[0]!.aborted).toBe(true);
    await expect(first).resolves.toBeInstanceOf(Error);
    expect(service.isBusy()).toBe(true);

    await bridge.handleInvoke('tablet', { op: 'end', callId: 'p2' }, push);
    expect(signals[1]!.aborted).toBe(false);
    await bridge.handleInvoke('phone', { op: 'end', callId: 'p2' }, push);
    expect(signals[1]!.aborted).toBe(true);
    await expect(second).resolves.toBeInstanceOf(Error);
    expect(service.isBusy()).toBe(false);
    expect(push).not.toHaveBeenCalled();
  });

  it('stops a preview when its controller disconnects', async () => {
    const { fetchSpeech, signals } = hangingSpeech();
    const { bridge, preview, service } = previewHarness(fetchSpeech);
    const running = preview('p1').catch((error: Error) => error);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    bridge.controllerGone('phone');
    await expect(running).resolves.toBeInstanceOf(Error);
    expect(service.isBusy()).toBe(false);
  });

  it('refuses a preview before synthesis when it cannot run and stays usable afterwards', async () => {
    const fetchSpeech = vi.fn<typeof fetch>(async () => new Response('nope', { status: 500 }));
    const { bridge, prepareRealtimeGuide, preview, push, service, setChanging, setDictating } = previewHarness(fetchSpeech);
    setDictating(true);
    await expect(preview('p1')).rejects.toThrow('busy');
    setDictating(false);
    setChanging(true);
    await expect(preview('p1')).rejects.toThrow('changing_account');
    setChanging(false);
    await expect(bridge.handleInvoke('phone', {
      op: 'preview-voice', callId: 'p1', text: 'Hello.',
      selection: { mode: 'realtime', providerId: 'xd', modelId: CINDY_REALTIME_MODEL_ID, protocol: 'openai-realtime', voice: 'marin' },
    }, push)).rejects.toThrow('model_unavailable');
    expect(prepareRealtimeGuide).toHaveBeenCalledWith(CINDY_REALTIME_MODEL_ID);
    expect(fetchSpeech).not.toHaveBeenCalled();
    await expect(preview('p1')).rejects.toThrow();
    expect(fetchSpeech).toHaveBeenCalled();
    expect(service.isBusy()).toBe(false);

    const encoded = previewHarness(fetchSpeech, [{
      id: 'mp3-only', name: 'MP3', providerId: 'xd', providerName: 'Cindy AI',
      protocol: 'openai', protocolLocked: true, outputFormat: 'mp3',
    }]);
    fetchSpeech.mockClear();
    await expect(encoded.preview('p1')).rejects.toThrow('model_unavailable');
    expect(fetchSpeech).not.toHaveBeenCalled();
  });

  it('auto-resolves saved realtime selection first, then falls back to cindy/realtime', () => {
    const models = [gatewayModel()];
    const fallback = resolveRemoteRealtimeSelection({ selection: null, sentencePlayback: true, customized: false }, models);
    expect(fallback).toEqual({
      selection: {
        mode: 'realtime',
        providerId: 'xd',
        modelId: CINDY_REALTIME_MODEL_ID,
        protocol: 'openai-realtime',
        voice: 'marin',
      },
      modelName: 'Cindy Realtime',
    });

    const saved = resolveRemoteRealtimeSelection(
      {
        selection: null,
        customized: true,
        realtimeSelection: {
          mode: 'realtime',
          providerId: 'xd',
          modelId: CINDY_REALTIME_MODEL_ID,
          protocol: 'openai-realtime',
          voice: 'coral',
        },
        sentencePlayback: true,
      },
      models,
    );
    expect(saved?.selection.voice).toBe('marin');
    expect(resolveRemoteRealtimeSelection({
      selection: null,
      customized: true,
      realtimeSelection: {
        mode: 'realtime', providerId: 'removed-byok', modelId: 'realtime',
        protocol: 'openai-realtime', voice: 'alloy',
      },
      sentencePlayback: true,
    }, models)).toBeNull();
    expect(resolveRemoteRealtimeSelection({ selection: null, sentencePlayback: true, customized: false }, [])).toBeNull();
  });

  it('probes, starts a remote realtime call, streams uplink/downlink PCM, handles interrupt, and cleans up on controllerGone', async () => {
    const mockServer = await startMockRealtimeServer();
    const createAudioGate = vi.fn(() => undefined);
    const pushed: Array<{ channel: string; payload: RemoteVoiceCallPushPayload }> = [];
    let bridge!: RemoteVoiceCallBridge;

    const service = new VoiceConversationService({
      owner: () => 'owner-1',
      hasDictation: () => false,
      assertCompanion: vi.fn(async () => undefined),
      models: () => [],
      createDialogue: () => fakeDialogue(),
      realtimeConnection: () => ({
        url: mockServer.url,
        headers: { authorization: 'Bearer test' },
        protocol: 'openai-realtime',
      }),
      createProvider: async () => {
        throw new Error('sidecar unavailable in unit test');
      },
      createAudioGate,
      connection: () => {
        throw new Error('unused');
      },
      fetch: globalThis.fetch,
      emit: (sender, event: VoiceConversationEvent) => {
        bridge.handleServiceEvent(sender, event);
      },
    });

    bridge = new RemoteVoiceCallBridge({
      service,
      assertCompanion: async () => undefined,
      isChangingAccount: () => false,
      readPreference: () => ({ selection: null, sentencePlayback: true, customized: false }),
      realtimeModels: () => [gatewayModel()],
      idleTimeoutMs: 60_000,
    });
    bridges.push(bridge);

    const sendPush = (channel: typeof DL_VOICE_CALL_EVENT_CHANNEL, payload: RemoteVoiceCallPushPayload) => {
      pushed.push({ channel, payload });
    };

    const probe = await bridge.handleInvoke(
      'mobile-1',
      { op: 'probe', botId: 'bot-1', sessionId: 'sess-1' },
      sendPush,
    );
    expect(probe).toMatchObject({ available: true, modelName: 'Cindy Realtime', voice: 'marin' });

    const started = await bridge.handleInvoke(
      'mobile-1',
      { op: 'start', callId: 'call-1', botId: 'bot-1', sessionId: 'sess-1', locale: 'zh-CN' },
      sendPush,
    );
    expect(started).toMatchObject({
      callId: 'call-1',
      inputGeneration: 0,
      protocol: 'openai-realtime',
      modelName: 'Cindy Realtime',
      voice: 'marin',
    });
    expect(createAudioGate).not.toHaveBeenCalled();

    const pcm16 = Buffer.alloc(640, 1);
    await bridge.handleInvoke(
      'mobile-1',
      { op: 'audio', callId: 'call-1', inputGeneration: 0, pcmBase64: pcm16.toString('base64') },
      sendPush,
    );
    await vi.waitFor(() =>
      expect(mockServer.received.some((m) => m.type === 'input_audio_buffer.append')).toBe(true),
    );

    const audioOut = Buffer.alloc(24_000, 2);
    mockServer.sendToClient({
      type: 'response.created',
      response: { id: 'resp-1' },
    });
    mockServer.sendToClient({
      type: 'response.audio.delta',
      response_id: 'resp-1',
      item_id: 'item-1',
      delta: audioOut.toString('base64'),
    });
    mockServer.sendToClient({
      type: 'response.done',
      response: { id: 'resp-1' },
    });

    await vi.waitFor(() =>
      expect(
        pushed.some(
          (entry) =>
            entry.channel === DL_VOICE_CALL_EVENT_CHANNEL &&
            entry.payload.event.type === 'realtime-audio-chunk' &&
            entry.payload.event.itemId === 'item-1' &&
            entry.payload.event.done === true,
        ),
      ).toBe(true),
    );

    const probeBusy = await bridge.handleInvoke(
      'mobile-2',
      { op: 'probe', botId: 'bot-1', sessionId: 'sess-1' },
      sendPush,
    );
    expect(probeBusy).toEqual({ available: false, reason: 'busy' });

    await bridge.handleInvoke(
      'mobile-1',
      { op: 'interrupt', callId: 'call-1', position: { itemId: 'item-1', playedMs: 320 } },
      sendPush,
    );
    await vi.waitFor(() =>
      expect(
        mockServer.received.some(
          (m) => m.type === 'conversation.item.truncate' && m.item_id === 'item-1' && m.audio_end_ms === 320,
        ),
      ).toBe(true),
    );

    bridge.controllerGone('mobile-1');
    await vi.waitFor(() => expect(service.isBusy()).toBe(false));
  });

  it.each(['late-bounded', 'late-service-bounded', 'unknown-new', 'early-bounded', 'unbounded', 'end', 'disconnect'] as const)(
    'keeps realtime pump ownership across %s cancellation with the real service and socket', async (action) => {
      const endpoint = await startMockRealtimeServer();
      const pushed: RemoteVoiceCallPushPayload['event'][] = [];
      const deferredInterrupts: VoiceConversationEvent[] = [];
      let bridge!: RemoteVoiceCallBridge;
      const service = new VoiceConversationService({
        owner: () => 'owner-1', hasDictation: () => false,
        assertCompanion: async () => undefined, models: () => [],
        createDialogue: () => fakeDialogue(),
        realtimeConnection: () => ({ url: endpoint.url, headers: {}, protocol: 'openai-realtime' }),
        createProvider: async () => { throw new Error('unused sidecar'); },
        connection: () => { throw new Error('unused speech'); },
        fetch: globalThis.fetch,
        emit: (sender, event) => {
          if (action === 'late-service-bounded' && event.event.type === 'realtime-interrupt') {
            deferredInterrupts.push(event);
          } else bridge.handleServiceEvent(sender, event);
        },
      });
      bridge = new RemoteVoiceCallBridge({
        service, assertCompanion: async () => undefined, isChangingAccount: () => false,
        readPreference: () => ({ selection: null, sentencePlayback: true, customized: false }),
        realtimeModels: () => [gatewayModel()], idleTimeoutMs: 60_000,
      });
      bridges.push(bridge);
      const sendPush = (_channel: string, payload: RemoteVoiceCallPushPayload) => pushed.push(payload.event);
      await bridge.handleInvoke('controller', {
        op: 'start', callId: 'boundary', botId: 'bot', sessionId: 'task', locale: 'en',
      }, sendPush);
      if (action === 'unknown-new') {
        const sequence = service.realtimeOutputSequence.bind(service);
        vi.spyOn(service, 'realtimeOutputSequence').mockImplementation((sender, callId, itemId) =>
          itemId === 'item-new' ? undefined : sequence(sender, callId, itemId));
      }
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const read = service.readSpeech.bind(service);
      const readItems: string[] = [];
      const completedReads: string[] = [];
      vi.spyOn(service, 'readSpeech').mockImplementation(async (sender, callId, itemId) => {
        const chunk = await read(sender, callId, itemId);
        readItems.push(itemId);
        await gate;
        completedReads.push(itemId);
        return chunk;
      });
      const begin = (response: string, item: string) => {
        endpoint.sendToClient({ type: 'response.created', response: { id: response } });
        endpoint.sendToClient({ type: 'response.audio.delta', response_id: response,
          item_id: item, delta: Buffer.alloc(4_800, 2).toString('base64') });
      };
      const boundedInterrupt = () => bridge.handleInvoke('controller', {
        op: 'interrupt', callId: 'boundary', throughResponse: 1,
      }, sendPush);
      try {
        begin('response-old', 'item-old');
        await vi.waitFor(() => expect(readItems).toContain('item-old'));
        endpoint.sendToClient({ type: 'response.done', response: { id: 'response-old' } });
        if (action === 'late-service-bounded') {
          endpoint.sendToClient({ type: 'input_audio_buffer.speech_started', item_id: 'user-input' });
          await vi.waitFor(() => expect(deferredInterrupts).toHaveLength(1));
          expect(deferredInterrupts[0].event).toMatchObject({ throughResponse: 1 });
        }
        if (action === 'early-bounded') await boundedInterrupt();
        begin('response-new', 'item-new');
        await vi.waitFor(() => expect(readItems).toContain('item-new'));
        expect(pushed.filter((e) => e.type === 'realtime-audio-chunk')).toHaveLength(0);
        if (action === 'late-bounded' || action === 'unknown-new') await boundedInterrupt();
        else if (action === 'late-service-bounded') {
          bridge.handleServiceEvent('remote:controller', deferredInterrupts[0]);
          await boundedInterrupt();
        }
        else if (action === 'unbounded') await bridge.handleInvoke('controller', {
          op: 'interrupt', callId: 'boundary',
        }, sendPush);
        else if (action === 'end') await bridge.handleInvoke('controller', {
          op: 'end', callId: 'boundary',
        }, sendPush);
        else if (action === 'disconnect') bridge.controllerGone('controller');
        release();
        await vi.waitFor(() => expect(completedReads).toEqual(['item-old', 'item-new']));
        const survives = ['late-bounded', 'late-service-bounded', 'unknown-new', 'early-bounded'].includes(action);
        if (survives) {
          endpoint.sendToClient({ type: 'response.done', response: { id: 'response-new' } });
          await vi.waitFor(() => expect(pushed.some((e) =>
            e.type === 'realtime-audio-chunk' && e.itemId === 'item-new' && e.done)).toBe(true));
        }
        const chunks = pushed.filter((e) => e.type === 'realtime-audio-chunk');
        expect(chunks.filter((e) => e.itemId === 'item-old')).toHaveLength(0);
        expect(chunks.filter((e) => e.itemId === 'item-new').reduce((sum, e) =>
          sum + Buffer.from(e.pcmBase64, 'base64').length, 0)).toBe(survives ? 4_800 : 0);
        if (action === 'end' || action === 'disconnect') {
          await vi.waitFor(() => expect(service.isBusy()).toBe(false));
        }
      } finally {
        release();
      }
    },
  );

  it('auto-ends an abandoned remote call when idle watchdog expires', async () => {
    const mockServer = await startMockRealtimeServer();
    let bridge!: RemoteVoiceCallBridge;
    const service = new VoiceConversationService({
      owner: () => 'owner-1',
      hasDictation: () => false,
      assertCompanion: async () => undefined,
      models: () => [],
      createDialogue: () => fakeDialogue(),
      realtimeConnection: () => ({
        url: mockServer.url,
        headers: { authorization: 'Bearer test' },
        protocol: 'openai-realtime',
      }),
      createProvider: async () => {
        throw new Error('no sidecar');
      },
      connection: () => {
        throw new Error('unused');
      },
      fetch: globalThis.fetch,
      emit: (sender, event) => bridge.handleServiceEvent(sender, event),
    });
    bridge = new RemoteVoiceCallBridge({
      service,
      assertCompanion: async () => undefined,
      isChangingAccount: () => false,
      readPreference: () => ({ selection: null, sentencePlayback: true, customized: false }),
      realtimeModels: () => [gatewayModel()],
      idleTimeoutMs: 80,
    });
    bridges.push(bridge);

    await bridge.handleInvoke(
      'mobile-1',
      { op: 'start', callId: 'call-timeout', botId: 'bot-1', sessionId: 'sess-1' },
      () => undefined,
    );
    expect(service.isBusy()).toBe(true);
    await vi.waitFor(() => expect(service.isBusy()).toBe(false), { timeout: 2_000 });
  });

  it('reads and updates remote realtime voice settings across Cindy AI tiers and BYOK models', async () => {
    const proModel: RealtimeVoiceModel = {
      id: CINDY_REALTIME_PRO_MODEL_ID,
      name: 'Cindy Realtime Pro',
      providerId: 'xd',
      providerName: 'Cindy AI',
      protocol: 'openai-realtime',
      protocolLocked: true,
      pickerVisible: true,
    };
    const byokModel: RealtimeVoiceModel = {
      id: 'gpt-realtime-2',
      name: 'gpt-realtime-2',
      providerId: 'openai-byok',
      providerName: 'OpenAI API',
      agent: 'codex',
      protocol: 'openai-realtime',
      protocolLocked: true,
      pickerVisible: true,
    };
    let saved: RealtimeVoiceSelection | undefined;
    let previous: RealtimeVoiceSelection | undefined;
    const bridge = new RemoteVoiceCallBridge({
      service: {} as unknown as VoiceConversationService,
      assertCompanion: async () => undefined,
      assertCompanionBot: async () => undefined,
      isChangingAccount: () => false,
      readPreference: () => ({
        selection: null,
        customized: !!saved,
        sentencePlayback: true,
        ...(saved ? { realtimeSelection: saved } : {}),
        ...(previous ? { previousRealtimeSelection: previous } : {}),
      }),
      writeRealtimePreference: async (_botId, next) => {
        if (next) {
          saved = next;
          previous = undefined;
        } else {
          previous = saved;
          saved = undefined;
        }
        return {
          selection: null,
          customized: !!saved,
          sentencePlayback: true,
          ...(saved ? { realtimeSelection: saved } : {}),
          ...(previous ? { previousRealtimeSelection: previous } : {}),
        };
      },
      realtimeModels: () => [
        gatewayModel(),
        {
          ...proModel,
          estimatedPerMinute: {
            tier: 'pro',
            currency: 'USD',
            min: 0.06,
            max: 0.15,
            rangeLabel: '$0.06–$0.15',
            source: 'live',
          },
        },
        byokModel,
      ],
    });
    bridges.push(bridge);

    const initial = await bridge.handleInvoke('mobile-1', { op: 'get-settings', botId: 'bot-1' }, () => undefined) as {
      models: Array<{
        id: string;
        systemVoices: Array<{ id: string }>;
        estimatedPerMinute?: { currency: string; min: number; max: number; rangeLabel: string; source?: string };
      }>;
      selection: RealtimeVoiceSelection | null;
      resolvedDefault: RealtimeVoiceSelection | null;
    };
    expect(initial.models.map((m) => m.id)).toEqual([
      CINDY_REALTIME_MODEL_ID,
      CINDY_REALTIME_PRO_MODEL_ID,
      'gpt-realtime-2',
    ]);
    expect(initial.models[0]!.systemVoices.map((v) => v.id)).toContain('marin');
    expect(initial.models[1]!.estimatedPerMinute).toEqual({
      currency: 'USD',
      min: 0.06,
      max: 0.15,
      rangeLabel: '$0.06–$0.15',
      source: 'live',
    });
    expect(initial.models[2]!.estimatedPerMinute).toBeUndefined();
    expect(initial.selection).toBeNull();
    expect(initial.resolvedDefault?.modelId).toBe(CINDY_REALTIME_MODEL_ID);

    const proChoice: RealtimeVoiceSelection = {
      mode: 'realtime',
      providerId: 'xd',
      modelId: CINDY_REALTIME_PRO_MODEL_ID,
      protocol: 'openai-realtime',
      voice: 'cedar',
    };
    const afterPro = await bridge.handleInvoke(
      'mobile-1',
      { op: 'set-settings', botId: 'bot-1', selection: proChoice },
      () => undefined,
    ) as { selection: RealtimeVoiceSelection | null };
    expect(afterPro.selection).toEqual(proChoice);

    const byokChoice: RealtimeVoiceSelection = {
      mode: 'realtime',
      providerId: 'openai-byok',
      agent: 'codex',
      modelId: 'gpt-realtime-2',
      protocol: 'openai-realtime',
      voice: 'alloy',
    };
    const afterByok = await bridge.handleInvoke(
      'mobile-1',
      { op: 'set-settings', botId: 'bot-1', selection: byokChoice },
      () => undefined,
    ) as { selection: RealtimeVoiceSelection | null };
    expect(afterByok.selection).toEqual(byokChoice);

    const afterReset = await bridge.handleInvoke(
      'mobile-1',
      { op: 'set-settings', botId: 'bot-1', selection: null },
      () => undefined,
    ) as { selection: RealtimeVoiceSelection | null; previousSelection: RealtimeVoiceSelection | null };
    expect(afterReset.selection).toBeNull();
    expect(afterReset.previousSelection).toEqual(byokChoice);
  });

  it.each([undefined, 'bot-1'])('loads only the target guide before starting a cold remote call (%s)', async botId => {
    const model = gatewayModel();
    model.realtimeVoice = {
      voices: [{ id: 'marin', name: 'Marin' }, { id: 'cedar', name: 'Cedar' }, { id: 'coral', name: 'Coral' }],
      defaultVoiceId: 'marin',
      speed: { min: 0.25, max: 1.5, default: 1 },
      tools: { supported: true }, inputTranscription: { supported: false },
    };
    const selection = {
      mode: 'realtime', providerId: 'xd', modelId: model.id, protocol: 'openai-realtime', voice: 'cedar', speed: 1.5,
    } as const;
    const settings = normalizeVoiceInputSettings({
      defaultRealtimeSelection: selection,
      ...(botId ? { companionVoiceOverrides: { [botId]: { realtimeVoice: 'coral' } } } : {}),
    });
    const gate = Promise.withResolvers<void>();
    let loaded = false;
    const prepareRealtimeGuide = vi.fn(async () => { await gate.promise; loaded = true; });
    const start = vi.fn<VoiceConversationService['start']>().mockResolvedValue({ callId: 'cold-call' });
    const bridge = new RemoteVoiceCallBridge({
      service: { isBusy: () => false, start, end: vi.fn(async () => undefined) } as unknown as VoiceConversationService,
      assertCompanion: async () => undefined,
      assertSession: async () => undefined,
      isChangingAccount: () => false,
      readSettings: () => settings,
      readPreference: id => companionVoicePreference(settings, id),
      realtimeModels: () => [loaded ? model : { ...model, realtimeVoice: undefined }],
      prepareRealtimeGuide,
    });
    bridges.push(bridge);
    const dialing = bridge.handleInvoke('mobile-1', {
      op: 'start', callId: 'cold-call', sessionId: 'session-1', ...(botId ? { botId } : {}),
    }, () => undefined);
    expect(prepareRealtimeGuide).toHaveBeenCalledExactlyOnceWith(model.id);
    expect(start).not.toHaveBeenCalled();
    gate.resolve();
    const chosenVoice = botId ? 'coral' : 'cedar';
    await expect(dialing).resolves.toMatchObject({ callId: 'cold-call', voice: chosenVoice });
    expect(start).toHaveBeenCalledWith(expect.any(String),
      expect.objectContaining({ ...selection, voice: chosenVoice }), expect.any(Object));
  });

  it.each(['other device', 'same device', 'hangup', 'revocation'] as const)(
    'preserves remote call ownership during a pending guide read: %s',
    async scenario => {
      const guide = Promise.withResolvers<void>();
      const prepareRealtimeGuide = vi.fn(() => guide.promise);
      const start = vi.fn<VoiceConversationService['start']>()
        .mockImplementation(async (_sender, input) => ({ callId: input.callId! }));
      const end = vi.fn(async () => undefined);
      const settings = normalizeVoiceInputSettings({});
      const bridge = new RemoteVoiceCallBridge({
        service: { isBusy: () => false, start, end } as unknown as VoiceConversationService,
        assertCompanion: async () => undefined,
        isChangingAccount: () => false,
        readSettings: () => settings,
        readPreference: id => companionVoicePreference(settings, id),
        realtimeModels: () => [gatewayModel()],
        prepareRealtimeGuide,
      });
      bridges.push(bridge);
      const sendPush = () => undefined;
      const dial = (deviceId: string, callId: string) =>
        bridge.handleInvoke(deviceId, { op: 'start', callId, sessionId: 'session-1' }, sendPush)
          .then(result => ({ result }), (error: Error) => ({ error: error.message }));

      const first = dial('A', 'call-a');
      expect(prepareRealtimeGuide).toHaveBeenCalledOnce();
      expect(start).not.toHaveBeenCalled();

      if (scenario === 'hangup') {
        await bridge.handleInvoke('A', { op: 'end', callId: 'call-a' }, sendPush);
      } else if (scenario === 'revocation') {
        bridge.controllerGone('A');
      }

      const nextDevice = scenario === 'same device' ? 'A' : 'B';
      const second = dial(nextDevice, 'call-next');
      guide.resolve();

      const [a, next] = await Promise.all([first, second]);
      const keepFirst = scenario === 'other device';
      expect(a).toMatchObject(keepFirst ? { result: { callId: 'call-a' } } : { error: 'call_ended' });
      expect(next).toMatchObject(keepFirst ? { error: 'busy' } : { result: { callId: 'call-next' } });
      expect(prepareRealtimeGuide).toHaveBeenCalledTimes(keepFirst ? 1 : 2);
      const activeDevice = keepFirst ? 'A' : nextDevice;
      const activeCall = keepFirst ? 'call-a' : 'call-next';
      expect(start).toHaveBeenCalledExactlyOnceWith(`remote:${activeDevice}`,
        expect.objectContaining({ callId: activeCall }), expect.any(Object));
      await expect(bridge.handleInvoke(activeDevice, { op: 'ping', callId: activeCall }, sendPush))
        .resolves.toEqual({ ok: true });
    },
  );

  it('supports ordinary local sessions, remote speech/TTS streaming with barge-in, get-voices, and v2 global/companion settings', async () => {
    const pushed: Array<{ channel: string; payload: RemoteVoiceCallPushPayload }> = [];
    const submitTurn = vi.fn<VoiceConversationService['submitTurn']>().mockResolvedValue(true);
    const speak = vi.fn(async (_sender: string, _callId: string, _requestId: string, text: string, streaming: boolean) =>
      streaming && text === '初稿。' ? { deferred: true as const } : { sampleRate: 24_000 },
    );
    let readCount = 0;
    const readSpeech = vi.fn(async () => {
      readCount += 1;
      if (readCount === 1) return { pcm: new Uint8Array(4800).fill(3).buffer, done: false };
      return { pcm: new ArrayBuffer(0), done: true };
    });
    const interrupt = vi.fn(async () => undefined);
    const finishUtterance = vi.fn(async () => undefined);
    const start = vi.fn(async (_sender: string, _input: unknown, _opts?: unknown) => undefined);
    const speechModel = {
      id: 'gpt-4o-mini-tts',
      name: 'GPT-4o Mini TTS',
      providerId: 'openai',
      providerName: 'OpenAI',
      agent: 'codex' as const,
      protocol: 'openai' as const,
      protocolLocked: true,
      defaultVoice: 'alloy',
    };
    const mp3Model = {
      ...speechModel, id: 'minimax/speech-2.8-turbo', providerId: 'openrouter', outputFormat: 'mp3' as const,
    };
    const fakeService = {
      isBusy: () => false,
      models: () => [speechModel],
      voices: vi.fn(async () => ({
        voices: [{ id: 'alloy', name: 'Alloy' }, { id: 'coral', name: 'Coral' }],
        source: 'reference' as const,
      })),
      start,
      submitTurn,
      speak,
      readSpeech,
      interrupt,
      finishUtterance,
      setRealtimeQuestion: vi.fn(),
      audio: vi.fn(),
      setInputMuted: vi.fn(async () => ({ inputGeneration: 1 })),
      end: vi.fn(async () => undefined),
    } as unknown as VoiceConversationService;

    let settings = normalizeVoiceInputSettings({
      voiceCallMode: 'speech',
      conversationSelection: {
        providerId: 'openai',
        agent: 'codex',
        modelId: 'gpt-4o-mini-tts',
        protocol: 'openai',
        voice: 'alloy',
      },
    });
    const assertSession = vi.fn(async () => undefined);

    const bridge = new RemoteVoiceCallBridge({
      service: fakeService,
      assertCompanion: async () => undefined,
      assertCompanionBot: async () => undefined,
      assertSession,
      isChangingAccount: () => false,
      readPreference: (botId) => ({
        selection: null,
        customized: false,
        sentencePlayback: true,
        ...(settings.companionVoiceOverrides?.[botId]
          ? { companionOverride: settings.companionVoiceOverrides[botId] }
          : {}),
      }),
      readSettings: () => settings,
      writeGlobalSettings: async (patch) => {
        settings = normalizeVoiceInputSettings({
          ...settings,
          ...(patch.mode !== undefined ? { voiceCallMode: patch.mode ?? undefined } : {}),
          ...(patch.speechSelection !== undefined
            ? { conversationSelection: patch.speechSelection ?? undefined }
            : {}),
          ...(patch.openingGreeting !== undefined
            ? { defaultOpeningGreetingOverride: patch.openingGreeting ?? undefined }
            : {}),
          ...(patch.playInteractionSound !== undefined
            ? { playInteractionSound: patch.playInteractionSound }
            : {}),
        });
        return {
          mode: settings.voiceCallMode ?? 'realtime',
          modeCustomized: Boolean(settings.voiceCallMode),
          realtimeSelection: settings.defaultRealtimeSelection ?? null,
          speechSelection: settings.conversationSelection ?? null,
          sentencePlayback: settings.defaultSentencePlaybackOverride ?? true,
          sentencePlaybackCustomized: settings.defaultSentencePlaybackOverride !== undefined,
          openingGreeting: settings.defaultOpeningGreetingOverride ?? true,
          openingGreetingCustomized: settings.defaultOpeningGreetingOverride !== undefined,
          customized: true,
        };
      },
      writeCompanionOverride: async (botId, next) => {
        const nextOverrides = { ...(settings.companionVoiceOverrides ?? {}) };
        if (next) nextOverrides[botId] = next;
        else delete nextOverrides[botId];
        settings = normalizeVoiceInputSettings({
          ...settings,
          companionVoiceOverrides: nextOverrides,
        });
        return {
          selection: null,
          customized: false,
          sentencePlayback: true,
          ...(next ? { companionOverride: next } : {}),
        };
      },
      realtimeModels: () => [gatewayModel()],
      speechModels: () => [mp3Model, speechModel],
      idleTimeoutMs: 60_000,
    });
    bridges.push(bridge);

    const sendPush = (channel: typeof DL_VOICE_CALL_EVENT_CHANNEL, payload: RemoteVoiceCallPushPayload) => {
      pushed.push({ channel, payload });
    };

    const globalSettings = await bridge.handleInvoke('mobile-1', { op: 'get-settings' }, sendPush) as {
      globalMode?: string;
      speechModels?: Array<{ id: string }>;
    };
    expect(globalSettings.globalMode).toBe('speech');
    expect(globalSettings.speechModels?.map((m) => m.id)).toEqual(['gpt-4o-mini-tts']);

    const voices = await bridge.handleInvoke(
      'mobile-1',
      { op: 'get-voices', providerId: 'openai', agent: 'codex', modelId: 'gpt-4o-mini-tts', protocol: 'openai' },
      sendPush,
    ) as { voices: Array<{ id: string }> };
    expect(voices.voices.map((v) => v.id)).toEqual(['alloy', 'coral']);

    const override = {
      mode: 'speech' as const, speechVoice: 'coral', realtimeVoice: 'saved-voice',
      realtimeModelKey: '["dashscope","codex","qwen-audio-3.0-realtime-plus"]',
      realtimeProtocol: 'qwen-audio-realtime' as const,
    };
    const updatedOverride = await bridge.handleInvoke(
      'mobile-1',
      { op: 'set-settings', botId: 'bot-1', override },
      sendPush,
    );
    expect(updatedOverride).toMatchObject({ companionOverride: override });

    const pcmSettings = settings;
    const mp3Selection = {
      providerId: mp3Model.providerId, agent: mp3Model.agent, modelId: mp3Model.id, voice: 'custom',
    };
    settings = normalizeVoiceInputSettings({ ...settings, conversationSelection: mp3Selection });
    await expect(bridge.handleInvoke('mobile-1', { op: 'probe', sessionId: 'sess-plain' }, sendPush))
      .resolves.toEqual({ available: false, reason: 'model_unavailable' });
    await expect(bridge.handleInvoke('mobile-1', {
      op: 'start', callId: 'call-mp3', sessionId: 'sess-plain',
    }, sendPush)).rejects.toThrow('model_unavailable');
    expect(start).not.toHaveBeenCalled();
    await expect(bridge.handleInvoke('mobile-1', {
      op: 'set-settings', scope: 'global', speechSelection: mp3Selection,
    }, sendPush)).rejects.toThrow('model_unavailable');
    settings = pcmSettings;

    const probe = await bridge.handleInvoke('mobile-1', { op: 'probe', sessionId: 'sess-plain' }, sendPush);
    expect(probe).toMatchObject({ available: true, mode: 'speech', modelName: 'GPT-4o Mini TTS' });
    expect(assertSession).toHaveBeenCalledWith('sess-plain', undefined);

    const started = await bridge.handleInvoke(
      'mobile-1',
      { op: 'start', callId: 'call-speech-1', sessionId: 'sess-plain', locale: 'zh-CN' },
      sendPush,
    );
    expect(started).toMatchObject({ callId: 'call-speech-1', mode: 'speech', modelName: 'GPT-4o Mini TTS' });

    const sender = start.mock.calls[0]![0];
    for (const text of ['quota', '用户说到一半的话', '']) {
      bridge.handleServiceEvent(sender, {
        callId: 'call-speech-1', inputGeneration: 1, event: { type: 'error', text },
      });
      expect(pushed.at(-1)?.payload).toMatchObject({
        callId: 'call-speech-1', event: { type: 'error', text: 'recognition_failed' },
      });
    }
    for (const [id, text] of [['farewell', '再见。'], ['exit', '结束语音']]) {
      bridge.handleServiceEvent(sender, {
        callId: 'call-speech-1',
        event: { type: 'utterance', id, text },
      });
      expect(pushed.at(-1)?.payload.event).toEqual({ type: 'utterance', id, text });
    }
    expect(submitTurn).not.toHaveBeenCalled();

    await bridge.handleInvoke('mobile-1', { op: 'set-question', callId: 'call-speech-1', pending: true }, sendPush);
    bridge.handleServiceEvent(sender, {
      callId: 'call-speech-1',
      event: { type: 'utterance', id: 'q1', text: '使用默认设置' },
    });
    expect(pushed.some((p) => p.payload.event.type === 'utterance' && p.payload.event.id === 'q1')).toBe(true);
    expect(submitTurn).not.toHaveBeenCalled();
    await bridge.handleInvoke('mobile-1', { op: 'set-question', callId: 'call-speech-1', pending: false }, sendPush);
    bridge.handleServiceEvent(sender, {
      callId: 'call-speech-1',
      event: { type: 'utterance', id: 'u1', text: '帮我查日志，再见' },
    });
    expect(submitTurn).toHaveBeenCalledWith(sender, 'call-speech-1', 'u1', '帮我查日志，再见', false);
    expect(pushed.some((p) => p.payload.event.type === 'realtime-thinking')).toBe(true);

    const partial = {
      version: 1 as const,
      callId: 'call-speech-1',
      startedAt: Date.now(),
      turns: [{ id: 'u1:reply', role: 'assistant' as const, text: '初稿。', createdAt: Date.now(), complete: false as const }],
      handoffs: [],
    };
    for (const text of ['The value is 3.', 'The value is 3.14', 'See [unfinished label.']) {
      bridge.handleServiceEvent(sender, {
        callId: partial.callId,
        event: { type: 'call-record', record: { ...partial, turns: [{ ...partial.turns[0]!, text }] } },
      });
    }
    expect(speak).not.toHaveBeenCalled();

    const decimalSentence = 'The value is 3.14.';
    const sendReply = (text: string) => bridge.handleServiceEvent(sender, {
      callId: partial.callId,
      event: { type: 'call-record', record: { ...partial, turns: [{ ...partial.turns[0]!, text }] } },
    });
    sendReply(decimalSentence + ' Next');
    await vi.waitFor(() => expect(pushed.some(({ payload: { event } }) =>
      event.type === 'realtime-audio-chunk' && event.itemId === 'sp-1' && event.done === true,
    )).toBe(true));
    expect(speak.mock.calls.map((args) => args.slice(3))).toEqual([[decimalSentence, true]]);

    sendReply(decimalSentence + ' 初稿。');
    const beforeNoise = interrupt.mock.calls.length;
    bridge.handleServiceEvent(sender, { callId: partial.callId, event: { type: 'speech-started' } });
    bridge.handleServiceEvent(sender, { callId: partial.callId, event: { type: 'speech-idle' } });
    bridge.handleServiceEvent(sender, {
      callId: partial.callId,
      event: { type: 'utterance', id: 'noise', text: ' ' },
    });
    expect(interrupt).toHaveBeenCalledTimes(beforeNoise);

    bridge.handleServiceEvent(sender, {
      callId: 'call-speech-1',
      event: {
        type: 'call-record',
        record: {
          version: 1,
          callId: 'call-speech-1',
          startedAt: Date.now(),
          turns: [
            {
              id: 'u1:reply',
              role: 'assistant',
              text: decimalSentence + ' 日志一切正常。\n\n[状态](https://example.test/status) ![图](https://example.test/a.png)\n\n```js\nsecret();\n```',
              createdAt: Date.now(),
              complete: true,
            },
          ],
          handoffs: [],
        },
      },
    });
    await vi.waitFor(() =>
      expect(
        pushed.some(
          (p) =>
            p.payload.event.type === 'realtime-audio-chunk' &&
            p.payload.event.sampleRate === 24_000 &&
            p.payload.event.itemId === 'sp-3' &&
            p.payload.event.done === true,
        ),
      ).toBe(true),
    );

    expect(speak.mock.calls.map((args) => args.slice(3))).toEqual([
      [decimalSentence, true],
      ['初稿。', true],
      ['日志一切正常。 状态', false],
    ]);

    await bridge.handleInvoke('mobile-1', { op: 'finish-utterance', callId: 'call-speech-1' }, sendPush);
    expect(finishUtterance).toHaveBeenCalledWith(sender, 'call-speech-1');

    bridge.handleServiceEvent(sender, {
      callId: partial.callId,
      event: { type: 'utterance', id: 'u2', text: '再检查一次' },
    });
    const stopEvent = pushed.map((push) => push.payload.event).reverse().find(
      (event) => event.type === 'realtime-interrupt',
    );
    expect(stopEvent).toMatchObject({ type: 'realtime-interrupt' });
    if (stopEvent?.type !== 'realtime-interrupt') throw new Error('missing stop event');
    const beforeAck = interrupt.mock.calls.length;
    for (let i = 0; i < 2; i += 1) {
      await expect(bridge.handleInvoke('mobile-1', {
        op: 'interrupt', callId: partial.callId,
        throughResponse: stopEvent.throughResponse,
        position: { itemId: 'sp-3', playedMs: 50 },
      }, sendPush)).resolves.toEqual({ ok: true });
    }
    expect(interrupt).toHaveBeenCalledTimes(beforeAck);

    const streaming = {
      ...partial,
      turns: [
        { ...partial.turns[0]!, id: 'u2:reply' },
        { ...partial.turns[0]!, id: 'earlier:reply:result', text: '任务结果。' },
      ],
    };
    bridge.handleServiceEvent(sender, { callId: partial.callId, event: { type: 'call-record', record: streaming } });
    await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(5));
    await bridge.handleInvoke('mobile-1', { op: 'interrupt', callId: partial.callId }, sendPush);
    const completed = {
      ...streaming,
      turns: streaming.turns.map((turn) => ({ ...turn, text: turn.text + '补充内容。', complete: true })),
    };
    bridge.handleServiceEvent(sender, { callId: partial.callId, event: { type: 'call-record', record: completed } });
    expect(pushed.at(-1)?.payload.event).toEqual({ type: 'call-record', record: completed });

    bridge.handleServiceEvent(sender, {
      callId: partial.callId,
      event: { type: 'utterance', id: 'u3', text: '继续' },
    });
    bridge.handleServiceEvent(sender, {
      callId: partial.callId,
      event: {
        type: 'call-record',
        record: {
          ...completed,
          turns: [...completed.turns, { ...completed.turns[0]!, id: 'u3:reply', text: '新的回复。' }],
        },
      },
    });
    await vi.waitFor(() => expect(speak).toHaveBeenLastCalledWith(
      sender, partial.callId, expect.any(String), '新的回复。', false,
    ));
    expect(speak.mock.calls.slice(5).map((args) => args[3])).toEqual(['新的回复。']);
  });

  it.each([
    'empty failed reply', 'streaming failed reply', 'inaudible reply',
    'failed handoff', 'accepted handoff', 'completed handoff', 'rejected input',
  ] as const)('settles a remote speech turn (%s)', async (outcome) => {
    const withAudio = outcome === 'streaming failed reply';
    const rejectedInput = outcome === 'rejected input';
    const resultPendingAtSettlement = outcome === 'completed handoff';
    const handoffState = outcome === 'accepted handoff' ? 'accepted'
      : outcome === 'completed handoff' ? 'completed'
      : outcome === 'failed handoff' ? 'failed' : undefined;
    const speechModel: VoiceConversationModel = {
      id: 'gpt-4o-mini-tts', name: 'GPT-4o Mini TTS', providerId: 'xd', providerName: 'Cindy AI',
      protocol: 'openai', protocolLocked: true, defaultVoice: 'alloy',
    };
    const speak = vi.fn<VoiceConversationService['speak']>().mockResolvedValue({ sampleRate: 24_000 });
    const chunk = { pcm: new Uint8Array(4800).buffer, done: true };
    const readSpeech = vi.fn<VoiceConversationService['readSpeech']>().mockResolvedValue(chunk);
    let releaseAudio = () => {};
    if (withAudio) readSpeech.mockResolvedValueOnce({ pcm: new Uint8Array(4801).fill(3).buffer, done: false });
    if (withAudio || resultPendingAtSettlement) {
      readSpeech.mockImplementationOnce(() => new Promise((resolve) => {
        releaseAudio = () => resolve(chunk);
      }));
    }
    const interrupt = vi.fn();
    const bridge = new RemoteVoiceCallBridge({
      service: {
        isBusy: () => false, start: vi.fn(), end: vi.fn(), interrupt,
        submitTurn: vi.fn().mockResolvedValueOnce(!rejectedInput).mockResolvedValue(true), speak, readSpeech,
      } as unknown as VoiceConversationService,
      assertCompanion: async () => {},
      assertSession: async () => {},
      isChangingAccount: () => false,
      readPreference: () => ({ selection: null, customized: false, sentencePlayback: true }),
      readSettings: () => normalizeVoiceInputSettings({ voiceCallMode: 'speech' }),
      realtimeModels: () => [],
      speechModels: () => [speechModel],
    });
    bridges.push(bridge);

    const callId = 'speech-settlement';
    const events: Array<RemoteVoiceCallPushPayload['event']> = [];
    await bridge.handleInvoke('mobile-1', { op: 'start', callId, sessionId: 'session' },
      (_channel, payload) => { events.push(payload.event); });
    const emit = (event: VoiceConversationEvent['event']) =>
      bridge.handleServiceEvent('remote:mobile-1', { callId, event });
    type CallRecord = Extract<VoiceConversationEvent['event'], { type: 'call-record' }>['record'];
    const publish = (turns: CallRecord['turns'], handoffs: CallRecord['handoffs'] = []) =>
      emit({ type: 'call-record', record: { version: 1, callId, startedAt: 1, turns, handoffs } });

    emit({ type: 'utterance', id: 'failed', text: 'First question' });
    expect(events.at(-1)?.type).toBe('realtime-thinking');
    const partial = { id: 'failed:reply', role: 'assistant' as const, text: 'Partial answer.', createdAt: 1, complete: false };
    if (withAudio) {
      publish([{ ...partial, text: 'Partial answer. More' }]);
      await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: 'realtime-audio-chunk' }));
      publish([{ ...partial, text: 'Partial answer. Queued sentence. More' }]);
    }

    const input: CallRecord['turns'][number] = {
      id: 'failed', role: 'user', text: 'First question', createdAt: 1, complete: true,
    };
    const handoff = { id: 'task', inputId: input.id, text: input.text };
    const backgroundResult = {
      ...partial, id: 'earlier:reply:result', text: 'Background result.', complete: true,
    };
    const pendingTurns = resultPendingAtSettlement ? [input, backgroundResult] : [input];
    if (handoffState) {
      publish(pendingTurns, [{ ...handoff, state: 'sending' }]);
      expect(events.at(-1)?.type).toBe('call-record');
      if (resultPendingAtSettlement) await vi.waitFor(() => expect(readSpeech).toHaveBeenCalledOnce());
    }
    const terminalTurns: CallRecord['turns'] = rejectedInput ? [] : handoffState
      ? handoffState === 'failed' ? [{ ...input, failed: true }] : pendingTurns
      : [{
        ...partial,
        text: withAudio ? partial.text : outcome === 'inaudible reply' ? '...' : '',
        failed: outcome !== 'inaudible reply',
        complete: true,
      }];
    const terminalHandoffs: CallRecord['handoffs'] = handoffState
      ? [{ ...handoff, state: handoffState }]
      : [];
    if (rejectedInput) {
      await vi.waitFor(() => expect(events.at(-1)?.type).toBe('realtime-interrupt'));
    } else {
      publish(terminalTurns, terminalHandoffs);
      expect(events.at(-1)).toMatchObject({ type: 'realtime-interrupt' });
      expect(events.at(-2)).toMatchObject({
        type: 'call-record', record: { turns: terminalTurns, handoffs: terminalHandoffs },
      });
    }
    expect(interrupt).toHaveBeenCalledTimes(outcome.endsWith('failed reply') ? 2 : 1);
    const firstAudio = events.find((event) => event.type === 'realtime-audio-chunk');
    releaseAudio();
    expect(events.some((event) => event.type === 'error' || event.type === 'ended')).toBe(false);

    if (handoffState === 'accepted') {
      publish([...terminalTurns, { ...backgroundResult, id: 'failed:reply:result' }], [{ ...handoff, state: 'completed' }]);
      expect(events.at(-1)?.type).toBe('call-record');
    }
    const hasBackgroundResult = handoffState === 'accepted' || resultPendingAtSettlement;
    if (hasBackgroundResult) {
      await vi.waitFor(() => expect(events.at(-1)?.type).toBe('realtime-audio-chunk'));
    }

    emit({ type: 'utterance', id: 'next', text: 'Next question' });
    const stopCount = events.filter((event) => event.type === 'realtime-interrupt').length;
    publish([...terminalTurns, { ...partial, id: 'next:reply', text: 'Recovered answer.', complete: true }], terminalHandoffs);
    await vi.waitFor(() => expect(speak).toHaveBeenLastCalledWith(
      'remote:mobile-1', callId, expect.any(String), 'Recovered answer.', false,
    ));
    expect(events.filter((event) => event.type === 'realtime-interrupt')).toHaveLength(stopCount);
    expect(speak.mock.calls.map((args) => args[3])).toEqual(
      [...(withAudio ? ['Partial answer.'] : []), ...(hasBackgroundResult ? ['Background result.'] : []), 'Recovered answer.'],
    );
    if (firstAudio) {
      expect(events.filter((event) => event.type === 'realtime-audio-chunk' &&
        event.itemId === firstAudio.itemId)).toEqual([firstAudio]);
      expect(firstAudio.pcmBase64).toBe(Buffer.alloc(4800, 3).toString('base64'));
      expect(events.at(-1)).toMatchObject({
        type: 'realtime-audio-chunk', pcmBase64: Buffer.from(chunk.pcm).toString('base64'), done: true,
      });
    }
  });

  it('exposes openingGreeting/playInteractionSound in global settings and start, and streams speech-mode opening greeting best-effort', async () => {
    let settings = normalizeVoiceInputSettings({
      voiceCallMode: 'speech',
      playInteractionSound: true,
    });
    const pushed: Array<{ channel: string; payload: RemoteVoiceCallPushPayload }> = [];
    const speak = vi.fn(async () => ({ sampleRate: 24_000 }));
    const readSpeech = vi
      .fn<() => Promise<{ pcm: ArrayBuffer; done: boolean }>>()
      .mockResolvedValueOnce({ pcm: new Uint8Array([1, 2, 3, 4]).buffer, done: true });
    const playOpeningGreeting = vi.fn(() => ({ played: true, text: 'Dash，我在，可以开始了。' }));

    const speechModel: VoiceConversationModel = {
      id: 'gpt-4o-mini-tts',
      name: 'GPT-4o Mini TTS',
      providerId: 'xd',
      providerName: 'Cindy AI',
      protocol: 'openai',
      protocolLocked: true,
      defaultVoice: 'alloy',
    };
    const service = {
      isBusy: () => false,
      start: vi.fn(async () => ({ callId: 'call-open-1' })),
      end: vi.fn(async () => {}),
      audio: vi.fn(),
      finishUtterance: vi.fn(),
      setInputMuted: vi.fn(async () => ({ inputGeneration: 1 })),
      setRealtimeQuestion: vi.fn(),
      interrupt: vi.fn(),
      submitTurn: vi.fn(async () => true),
      speak,
      readSpeech,
      playOpeningGreeting,
      models: () => [speechModel],
      voices: vi.fn(async () => ({ source: 'reference' as const, voices: [{ id: 'alloy', name: 'Alloy' }] })),
    } as unknown as VoiceConversationService;

    const bridge = new RemoteVoiceCallBridge({
      service,
      assertCompanion: async () => {},
      assertSession: async () => {},
      isChangingAccount: () => false,
      readPreference: () => ({ selection: null, customized: false, sentencePlayback: true }),
      readSettings: () => settings,
      writeGlobalSettings: async (patch) => {
        settings = normalizeVoiceInputSettings({
          ...settings,
          ...(patch.openingGreeting !== undefined
            ? { defaultOpeningGreetingOverride: patch.openingGreeting ?? undefined }
            : {}),
          ...(patch.playInteractionSound !== undefined
            ? { playInteractionSound: patch.playInteractionSound }
            : {}),
        });
        return {
          mode: settings.voiceCallMode ?? 'realtime',
          modeCustomized: Boolean(settings.voiceCallMode),
          realtimeSelection: null,
          speechSelection: null,
          sentencePlayback: true,
          sentencePlaybackCustomized: false,
          openingGreeting: settings.defaultOpeningGreetingOverride ?? true,
          openingGreetingCustomized: settings.defaultOpeningGreetingOverride !== undefined,
          customized: settings.defaultOpeningGreetingOverride !== undefined,
        };
      },
      realtimeModels: () => [],
      speechModels: () => [speechModel],
      idleTimeoutMs: 60_000,
    });
    bridges.push(bridge);

    const sendPush = (channel: typeof DL_VOICE_CALL_EVENT_CHANNEL, payload: RemoteVoiceCallPushPayload) => {
      pushed.push({ channel, payload });
    };

    await expect(bridge.handleInvoke('mobile-1', { op: 'get-settings' }, sendPush)).resolves.toMatchObject({
      openingGreeting: true,
      openingGreetingCustomized: false,
      playInteractionSound: true,
    });

    await expect(
      bridge.handleInvoke(
        'mobile-1',
        { op: 'set-settings', scope: 'global', openingGreeting: false, playInteractionSound: false },
        sendPush,
      ),
    ).resolves.toMatchObject({
      openingGreeting: false,
      openingGreetingCustomized: true,
      playInteractionSound: false,
    });
    await expect(
      bridge.handleInvoke(
        'mobile-1',
        { op: 'start', callId: 'call-open-0', sessionId: 'sess-1' },
        sendPush,
      ),
    ).resolves.toMatchObject({
      callId: 'call-open-0',
      playInteractionSound: false,
      openingGreeting: false,
    });
    await bridge.handleInvoke('mobile-1', { op: 'end', callId: 'call-open-0' }, sendPush);

    await bridge.handleInvoke(
      'mobile-1',
      { op: 'set-settings', scope: 'global', openingGreeting: null, playInteractionSound: true },
      sendPush,
    );
    await expect(
      bridge.handleInvoke(
        'mobile-1',
        { op: 'start', callId: 'call-open-1', sessionId: 'sess-1' },
        sendPush,
      ),
    ).resolves.toMatchObject({
      callId: 'call-open-1',
      mode: 'speech',
      playInteractionSound: true,
      openingGreeting: true,
    });
    await expect(
      bridge.handleInvoke(
        'mobile-1',
        { op: 'play-opening-greeting', callId: 'call-open-1' },
        sendPush,
      ),
    ).resolves.toEqual({ played: true, text: 'Dash，我在，可以开始了。' });
    await vi.waitFor(() =>
      expect(pushed.some((p) => p.payload.event.type === 'realtime-audio-chunk')).toBe(true),
    );
    expect(speak).toHaveBeenCalledWith(
      'remote:mobile-1',
      'call-open-1',
      expect.any(String),
      'Dash，我在，可以开始了。',
      false,
    );

    speak.mockRejectedValueOnce(new Error('transient_tts_error'));
    await bridge.handleInvoke(
      'mobile-1',
      { op: 'play-opening-greeting', callId: 'call-open-1' },
      sendPush,
    );
    await Promise.resolve();
    expect(pushed.some((p) => p.payload.event.type === 'error')).toBe(false);
  });

  it('exposes append-only recommendedTier and handles realtimeTier / realtimeTierVoice global updates', async () => {
    const qwenGuide = {
      voices: [
        { id: 'longanqian_v3.1', name: 'longanqian_v3.1' },
        { id: 'Cherry', name: 'Cherry' },
      ],
      defaultVoiceId: 'longanqian_v3.1',
      tools: { supported: true },
      inputTranscription: { supported: false },
    };
    const models: RealtimeVoiceModel[] = [
      {
        id: 'qwen-audio-3.1-realtime-flash',
        name: 'Qwen 3.1 Flash',
        providerId: 'xd',
        providerName: 'Cindy AI',
        protocol: 'openai-realtime',
        protocolLocked: true,
        recommendedTier: 'standard',
        realtimeVoice: qwenGuide,
      },
      {
        id: 'qwen-audio-3.1-realtime-plus',
        name: 'Qwen 3.1 Plus',
        providerId: 'xd',
        providerName: 'Cindy AI',
        protocol: 'openai-realtime',
        protocolLocked: true,
        recommendedTier: 'pro',
        realtimeVoice: qwenGuide,
      },
    ];
    let currentSettings = normalizeVoiceInputSettings({});
    const { updateGlobalRealtimeTierPreference } = await import('../preferences.js');
    const bridge = new RemoteVoiceCallBridge({
      service: { isBusy: () => false } as unknown as VoiceConversationService,
      assertCompanion: async () => {},
      isChangingAccount: () => false,
      readPreference: () => ({ selection: null, customized: false, sentencePlayback: true }),
      readSettings: () => currentSettings,
      writeGlobalSettings: async (patch) => {
        if ('realtimeTier' in patch || 'realtimeTierVoice' in patch) {
          currentSettings = normalizeVoiceInputSettings({
            ...currentSettings,
            ...updateGlobalRealtimeTierPreference(
              currentSettings,
              patch.realtimeTier ?? 'standard',
              patch.realtimeTierVoice,
            ),
          });
        }
        const { globalVoicePreference } = await import('../preferences.js');
        return globalVoicePreference(currentSettings);
      },
      realtimeModels: () => models,
      speechModels: () => [],
    });
    bridges.push(bridge);

    const initial = (await bridge.handleInvoke('mobile-1', { op: 'get-settings' }, vi.fn())) as any;
    expect(initial.models.map((m: any) => m.recommendedTier)).toEqual(['standard', 'pro']);
    expect(initial.globalRealtimeTier).toBe('standard');
    expect(initial.globalRealtimeSelection).toBeNull();
    expect(initial.resolvedDefault).toMatchObject({
      modelId: 'qwen-audio-3.1-realtime-flash',
      voice: 'longanqian_v3.1',
    });

    const updated = (await bridge.handleInvoke(
      'mobile-1',
      {
        op: 'set-settings',
        scope: 'global',
        realtimeTier: 'pro',
        realtimeTierVoice: { voice: 'Cherry' },
      },
      vi.fn(),
    )) as any;
    expect(currentSettings.defaultRealtimeSelection).toBeUndefined();
    expect(currentSettings.defaultRealtimeTier).toBe('pro');
    expect(updated.globalRealtimeTier).toBe('pro');
    expect(updated.globalRealtimeTierCustomized).toBe(true);
    expect(updated.globalRealtimeSelection).toBeNull();
    expect(updated.resolvedDefault).toMatchObject({
      modelId: 'qwen-audio-3.1-realtime-plus',
      voice: 'Cherry',
    });
  });

  it('normalizes custom realtime selections against the current guide before phone edits', async () => {
    const guide = {
      voices: [{ id: 'marin', name: 'Marin' }],
      defaultVoiceId: 'marin',
      speed: { min: 0.85, default: 1, max: 1.5 },
      tools: { supported: true },
      inputTranscription: { supported: false },
    };
    const customModel: RealtimeVoiceModel = {
      id: 'qwen-audio-custom',
      name: 'Qwen Custom',
      providerId: 'xd',
      providerName: 'Cindy AI',
      protocol: 'openai-realtime',
      protocolLocked: true,
      realtimeVoice: guide,
    };
    const staleSelection: RealtimeVoiceSelection = {
      mode: 'realtime',
      providerId: 'xd',
      modelId: customModel.id,
      protocol: 'openai-realtime',
      voice: 'Cherry',
      speed: 1.4,
    };
    let currentSettings = normalizeVoiceInputSettings({
      defaultRealtimeSelection: staleSelection,
      previousDefaultRealtimeSelection: { ...staleSelection, speed: 1.1 },
    });
    const bridge = new RemoteVoiceCallBridge({
      service: { isBusy: () => false } as unknown as VoiceConversationService,
      assertCompanion: async () => {},
      isChangingAccount: () => false,
      readPreference: () => ({
        selection: null,
        customized: true,
        sentencePlayback: true,
        realtimeSelection: { ...staleSelection, speed: 1.2 },
      }),
      readSettings: () => currentSettings,
      writeGlobalSettings: async (patch) => {
        const { globalVoicePreference, updateGlobalRealtimePreference } = await import('../preferences.js');
        if (patch.realtimeSelection !== undefined) {
          currentSettings = normalizeVoiceInputSettings({
            ...currentSettings,
            ...updateGlobalRealtimePreference(currentSettings, patch.realtimeSelection),
          });
        }
        return globalVoicePreference(currentSettings);
      },
      realtimeModels: () => [customModel],
      speechModels: () => [],
    });
    bridges.push(bridge);

    const initial = (await bridge.handleInvoke('mobile-1', { op: 'get-settings' }, vi.fn())) as any;
    expect(initial.globalRealtimeSelection).toMatchObject({
      modelId: customModel.id,
      voice: 'marin',
      speed: 1,
    });
    expect(initial.previousSelection).toMatchObject({ voice: 'marin', speed: 1 });

    const companion = (await bridge.handleInvoke(
      'mobile-1',
      { op: 'get-settings', botId: 'bot-1' },
      vi.fn(),
    )) as any;
    expect(companion.selection).toMatchObject({ voice: 'marin', speed: 1 });

    const updated = (await bridge.handleInvoke(
      'mobile-1',
      {
        op: 'set-settings',
        scope: 'global',
        realtimeSelection: { ...initial.globalRealtimeSelection, speed: 1.25 },
      },
      vi.fn(),
    )) as any;
    expect(updated.globalRealtimeSelection).toMatchObject({ voice: 'marin', speed: 1.25 });

    const effective = resolveEffectiveVoiceCallConfig({
      settings: currentSettings,
      realtimeModels: [customModel],
      speechModels: [],
    });
    expect(effective.realtimeSelection).toMatchObject({ voice: 'marin', speed: 1.25 });
  });

  it('filters Desktop-only DashScope notice events from the versioned mobile wire while forwarding ended', async () => {
    const pushed: Array<{ channel: string; payload: RemoteVoiceCallPushPayload }> = [];
    const realtimeModel: RealtimeVoiceModel = {
      id: 'cindy/realtime',
      name: 'Cindy Realtime',
      providerId: 'xd',
      providerName: 'Cindy AI',
      protocol: 'openai-realtime',
      protocolLocked: true,
    };
    const service = {
      isBusy: () => false,
      start: vi.fn(async () => ({ callId: 'call-native-filter' })),
      end: vi.fn(async () => {}),
      audio: vi.fn(),
      finishUtterance: vi.fn(),
      setInputMuted: vi.fn(async () => ({ inputGeneration: 1 })),
      setRealtimeQuestion: vi.fn(),
      interrupt: vi.fn(),
      models: () => [],
      voices: vi.fn(async () => ({ source: 'reference' as const, voices: [] })),
    } as unknown as VoiceConversationService;
    const bridge = new RemoteVoiceCallBridge({
      service,
      assertCompanion: async () => {},
      assertSession: async () => {},
      isChangingAccount: () => false,
      readPreference: () => ({ selection: null, customized: false, sentencePlayback: true }),
      realtimeModels: () => [realtimeModel],
      speechModels: () => [],
    });
    bridges.push(bridge);

    await bridge.handleInvoke(
      'mobile-1',
      { op: 'start', callId: 'call-native-filter', sessionId: 'sess-1' },
      (channel, payload) => pushed.push({ channel, payload }),
    );
    bridge.handleServiceEvent('remote:mobile-1', {
      callId: 'call-native-filter',
      inputGeneration: 0,
      event: { type: 'realtime-request-rejected' },
    });
    bridge.handleServiceEvent('remote:mobile-1', {
      callId: 'call-native-filter',
      inputGeneration: 0,
      event: { type: 'realtime-idle-ended' },
    });
    bridge.handleServiceEvent('remote:mobile-1', {
      callId: 'call-native-filter',
      inputGeneration: 0,
      event: { type: 'realtime-reconnect-audio-lost' },
    });
    expect(pushed).toEqual([]);

    bridge.handleServiceEvent('remote:mobile-1', {
      callId: 'call-native-filter',
      inputGeneration: 0,
      event: { type: 'ended' },
    });
    expect(pushed.map((entry) => entry.payload.event)).toEqual([{ type: 'ended' }]);
  });

  it('returns the server-confirmed realtime model from remote start and forwards model updates', async () => {
    const pushed: Array<{ channel: string; payload: RemoteVoiceCallPushPayload }> = [];
    const realtimeModel: RealtimeVoiceModel = {
      id: CINDY_REALTIME_MODEL_ID,
      name: 'Cindy Realtime',
      providerId: 'xd',
      providerName: 'Cindy AI',
      protocol: 'openai-realtime',
      protocolLocked: true,
      pickerVisible: true,
      realtimeVoice: {
        voices: [{ id: 'marin', name: 'Marin' }],
        defaultVoiceId: 'marin',
        tools: { supported: true },
        inputTranscription: { supported: false },
      },
    };
    const start = vi.fn(async () => ({
      callId: 'call-model',
      serverModel: 'gpt-realtime-2-2026-09-01',
    }));
    const service = {
      isBusy: () => false,
      start,
      end: vi.fn(async () => {}),
      audio: vi.fn(),
      finishUtterance: vi.fn(),
      setInputMuted: vi.fn(async () => ({ inputGeneration: 1 })),
      setRealtimeQuestion: vi.fn(),
      interrupt: vi.fn(),
      models: () => [],
      voices: vi.fn(async () => ({ source: 'reference' as const, voices: [] })),
    } as unknown as VoiceConversationService;
    const bridge = new RemoteVoiceCallBridge({
      service,
      assertCompanion: async () => {},
      assertSession: async () => {},
      isChangingAccount: () => false,
      readPreference: () => ({ selection: null, customized: false, sentencePlayback: true }),
      realtimeModels: () => [realtimeModel],
      speechModels: () => [],
    });
    bridges.push(bridge);
    const sendPush = (channel: typeof DL_VOICE_CALL_EVENT_CHANNEL, payload: RemoteVoiceCallPushPayload) => {
      pushed.push({ channel, payload });
    };

    const started = await bridge.handleInvoke(
      'mobile-1',
      { op: 'start', callId: 'call-model', sessionId: 'sess-1' },
      sendPush,
    );
    expect(started).toMatchObject({
      callId: 'call-model',
      mode: 'realtime',
      serverModel: 'gpt-realtime-2-2026-09-01',
    });

    bridge.handleServiceEvent('remote:mobile-1', {
      callId: 'call-model',
      inputGeneration: 1,
      event: { type: 'realtime-model', serverModel: 'gpt-realtime-2-2026-10-01' },
    });
    expect(pushed.at(-1)?.payload).toEqual({
      callId: 'call-model',
      inputGeneration: 1,
      event: { type: 'realtime-model', serverModel: 'gpt-realtime-2-2026-10-01' },
    });

    bridge.handleServiceEvent('remote:mobile-1', {
      callId: 'call-model',
      inputGeneration: 2,
      event: { type: 'realtime-model' },
    });
    expect(pushed.at(-1)?.payload).toEqual({
      callId: 'call-model',
      inputGeneration: 2,
      event: { type: 'realtime-model' },
    });
  });
});
