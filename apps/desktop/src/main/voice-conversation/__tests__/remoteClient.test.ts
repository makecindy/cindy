import { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DL_VOICE_CALL_CHANNEL,
  DL_VOICE_CALL_EVENT_CHANNEL,
  providerShareHostPeer,
  sharedTaskHostPeer,
  type InvokeResultPayload,
  type RemoteVoiceCallPushPayload,
  type RemoteVoiceCallRequest,
} from '@cindy/device-link';
import type { AsrProvider, AudioGate } from '@cindy/voice-input-core';
import { DEVICE_LINK_PUSH } from '../../../shared/deviceLinkIpc.js';
import {
  CINDY_REALTIME_MODEL_ID,
  type RealtimeVoiceModel,
} from '../../../shared/realtimeVoice.js';
import { normalizeVoiceInputSettings } from '../../../shared/voiceInputData.js';
import type { VoiceConversationEvent } from '../../../shared/voiceConversation.js';
import type { CompanionCallDialogue } from '../dialogue.js';
import { companionVoicePreference } from '../preferences.js';
import { hasVoiceConversationLease } from '../lease.js';
import { RemoteVoiceCallBridge } from '../remoteBridge.js';
import {
  DesktopRemoteVoiceClient,
  type DesktopRemoteVoiceTransport,
} from '../remoteClient.js';
import { VoiceConversationService } from '../service.js';

function createFakeTransport() {
  const eventListeners = new Set<(deviceId: string, payload: unknown) => void>();
  const pushListeners = new Set<(deviceId: string, channel: string) => void>();
  const invoke = vi.fn<DesktopRemoteVoiceTransport['invoke']>(async () => ({
    ok: true,
    result: {
      callId: 'call-1',
      inputGeneration: 1,
      mode: 'realtime',
      protocol: 'openai-realtime',
      modelName: 'Cindy Realtime',
      voice: 'marin',
      openingGreeting: true,
      playInteractionSound: true,
    },
  }));
  const transport: DesktopRemoteVoiceTransport = {
    invoke,
    subscribeEvent: (listener) => {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
    subscribePushChannel: (listener) => {
      pushListeners.add(listener);
      return () => {
        pushListeners.delete(listener);
      };
    },
  };
  return {
    transport,
    invoke,
    pushEvent: (deviceId: string, payload: unknown) => {
      for (const listener of eventListeners) listener(deviceId, payload);
    },
    pushChannel: (deviceId: string, channel: string) => {
      for (const listener of pushListeners) listener(deviceId, channel);
    },
  };
}

function makePcm(byteLength: number, fill = 0x12): ArrayBuffer {
  const bytes = new Uint8Array(byteLength);
  bytes.fill(fill);
  return bytes.buffer;
}

describe('DesktopRemoteVoiceClient', () => {
  const servers: WebSocketServer[] = [];
  const bridges: RemoteVoiceCallBridge[] = [];
  const clients: DesktopRemoteVoiceClient[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const client of clients.splice(0)) {
      await client.end(1);
    }
    for (const bridge of bridges.splice(0)) {
      bridge.endAll();
    }
    for (const server of servers.splice(0)) {
      for (const ws of server.clients) ws.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(hasVoiceConversationLease()).toBe(false);
  });

  it('starts a remote call, acquires and releases the shared lease, and forwards lifecycle ops', async () => {
    const fake = createFakeTransport();
    const events: VoiceConversationEvent[] = [];
    const client = new DesktopRemoteVoiceClient({
      getTransport: () => fake.transport,
      hasDictation: () => false,
      isBusy: () => false,
      isAccountChanging: () => false,
      owner: () => 'owner-1',
      emit: (_sender, event) => events.push(event),
      pingIntervalMs: 60_000,
    });
    clients.push(client);

    const started = await client.start(1, {
      remote: true,
      deviceId: 'mac-studio',
      callId: 'call-1',
      sessionId: 'sess-1',
      locale: 'zh-CN',
    });
    expect(started).toEqual({
      callId: 'call-1',
      inputGeneration: 1,
      mode: 'realtime',
      openingGreeting: true,
      playInteractionSound: true,
    });
    expect(hasVoiceConversationLease()).toBe(true);
    expect(client.isBusy()).toBe(true);
    expect(client.ownsCall(1, 'call-1')).toBe(true);
    expect(fake.invoke).toHaveBeenCalledWith('mac-studio', DL_VOICE_CALL_CHANNEL, [
      { op: 'start', callId: 'call-1', sessionId: 'sess-1', locale: 'zh-CN' },
    ]);

    fake.invoke.mockResolvedValueOnce({ ok: true, result: { played: true, text: '你好！' } });
    expect(await client.playOpeningGreeting(1, 'call-1')).toEqual({
      played: true,
      text: '你好！',
    });

    fake.invoke.mockResolvedValueOnce({ ok: true, result: { ok: true } });
    await client.setRealtimeQuestion(1, 'call-1', true);
    expect(fake.invoke).toHaveBeenLastCalledWith('mac-studio', DL_VOICE_CALL_CHANNEL, [
      { op: 'set-question', callId: 'call-1', pending: true },
    ]);

    fake.invoke.mockResolvedValueOnce({ ok: true, result: { inputGeneration: 2 } });
    expect(await client.setInputMuted(1, 'call-1', true)).toEqual({ inputGeneration: 2 });

    fake.invoke.mockResolvedValueOnce({ ok: true, result: { ok: true } });
    await client.end(1, 'call-1');
    expect(hasVoiceConversationLease()).toBe(false);
    expect(client.isBusy()).toBe(false);
    expect(fake.invoke).toHaveBeenLastCalledWith('mac-studio', DL_VOICE_CALL_CHANNEL, [
      { op: 'end', callId: 'call-1' },
    ]);
    expect(events).toEqual([]);
  });

  it('returns the server-confirmed realtime model from remote start and relays model updates', async () => {
    const fake = createFakeTransport();
    fake.invoke.mockResolvedValueOnce({
      ok: true,
      result: {
        callId: 'call-model',
        inputGeneration: 0,
        mode: 'realtime',
        protocol: 'openai-realtime',
        modelName: 'Cindy Realtime',
        voice: 'marin',
        serverModel: 'gpt-realtime-2-2026-09-01',
      },
    });
    const events: VoiceConversationEvent[] = [];
    const client = new DesktopRemoteVoiceClient({
      getTransport: () => fake.transport,
      hasDictation: () => false,
      isBusy: () => false,
      isAccountChanging: () => false,
      owner: () => 'owner-1',
      emit: (_sender, event) => events.push(event),
      pingIntervalMs: 60_000,
    });
    clients.push(client);

    const started = await client.start(1, {
      remote: true,
      deviceId: 'mac-studio',
      callId: 'call-model',
      sessionId: 'sess-1',
    });
    expect(started).toMatchObject({
      callId: 'call-model',
      mode: 'realtime',
      serverModel: 'gpt-realtime-2-2026-09-01',
    });

    fake.pushEvent('mac-studio', {
      callId: 'call-model',
      inputGeneration: 1,
      event: { type: 'realtime-model', serverModel: 'gpt-realtime-2-2026-10-01' },
    });
    expect(events.at(-1)).toEqual({
      callId: 'call-model',
      inputGeneration: 1,
      event: { type: 'realtime-model', serverModel: 'gpt-realtime-2-2026-10-01' },
    });

    fake.pushEvent('mac-studio', {
      callId: 'call-model',
      inputGeneration: 2,
      event: { type: 'realtime-model' },
    });
    expect(events.at(-1)).toEqual({
      callId: 'call-model',
      inputGeneration: 2,
      event: { type: 'realtime-model' },
    });

    fake.invoke.mockResolvedValueOnce({ ok: true, result: { ok: true } });
    await client.end(1, 'call-model');
  });

  it('rejects scoped peers, busy state, and account transitions without touching transport', async () => {
    const fake = createFakeTransport();
    let changing = false;
    let busy = false;
    const client = new DesktopRemoteVoiceClient({
      getTransport: () => fake.transport,
      hasDictation: () => false,
      isBusy: () => busy,
      isAccountChanging: () => changing,
      owner: () => 'owner-1',
      emit: vi.fn(),
    });
    clients.push(client);

    await expect(
      client.start(1, {
        remote: true,
        deviceId: sharedTaskHostPeer('share-1', 'host-1'),
        callId: 'c-shared',
        sessionId: 'sess-1',
      }),
    ).rejects.toThrow('remote_unsupported_host');
    await expect(
      client.start(1, {
        remote: true,
        deviceId: providerShareHostPeer('ps-1', 'host-1'),
        callId: 'c-provider',
        sessionId: 'sess-1',
      }),
    ).rejects.toThrow('remote_unsupported_host');

    busy = true;
    await expect(
      client.start(1, {
        remote: true,
        deviceId: 'mac-studio',
        callId: 'c-busy',
        sessionId: 'sess-1',
      }),
    ).rejects.toThrow('busy');
    busy = false;

    changing = true;
    await expect(
      client.start(1, {
        remote: true,
        deviceId: 'mac-studio',
        callId: 'c-changing',
        sessionId: 'sess-1',
      }),
    ).rejects.toThrow('changing_account');
    expect(fake.invoke).not.toHaveBeenCalled();
    expect(hasVoiceConversationLease()).toBe(false);
  });

  it.each([
    [{ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'not allowed' } }, true, 'remote_unsupported_host'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_CALL_UNAVAILABLE' } }, false, 'remote_unsupported_host'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_CALL_UNAVAILABLE: Voice call service is not ready' } }, false, 'remote_unsupported_host'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'invalid_request' } }, true, 'remote_unsupported_host'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'INVALID_PARAMS: invalid_request' } }, true, 'remote_unsupported_host'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_MODEL_UNAVAILABLE' } }, false, 'remote_model_unavailable'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_MODEL_UNAVAILABLE: model_unavailable' } }, false, 'remote_model_unavailable'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'speech_format_unsupported' } }, false, 'remote_model_unavailable'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_CALL_FAILED: speech_format_unsupported' } }, false, 'remote_model_unavailable'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_CONVERSATION_BUSY' } }, false, 'busy'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_CONVERSATION_BUSY: busy' } }, false, 'busy'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_QUOTA_EXCEEDED' } }, false, 'quota_exceeded'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_QUOTA_EXCEEDED: quota_exceeded' } }, false, 'quota_exceeded'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_REALTIME_GUIDE_OUTDATED' } }, false, 'realtime_guide_outdated'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_CALL_FAILED: realtime_guide_outdated' } }, false, 'realtime_guide_outdated'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_CALL_FAILED: invalid_companion' } }, false, 'invalid_companion'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_CALL_FAILED: invalid_session' } }, false, 'invalid_session'],
    [{ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'offline' } }, false, 'remote_host_offline'],
    [{ ok: false, error: { code: 'REMOTE_DISABLED', message: 'disabled' } }, false, 'remote_host_offline'],
    [{ ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } }, false, 'remote_host_offline'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: '[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized' } }, false, 'remote_host_offline'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_CALL_FAILED: upstream server is busy, please retry' } }, false, 'connection'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_CALL_FAILED: SQLITE_BUSY: database is locked' } }, false, 'connection'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_CALL_FAILED: upstream invalid_request_error' } }, true, 'connection'],
    [{ ok: false, error: { code: 'IPC_ERROR', message: 'VOICE_CALL_FAILED: upstream call ended unexpectedly' } }, false, 'connection'],
  ] as const)('classifies remote start error %j as %s', async (response, ordinary, expected) => {
    const fake = createFakeTransport();
    fake.invoke.mockResolvedValueOnce(response as InvokeResultPayload);
    const client = new DesktopRemoteVoiceClient({
      getTransport: () => fake.transport,
      hasDictation: () => false,
      isBusy: () => false,
      isAccountChanging: () => false,
      owner: () => 'owner-1',
      emit: vi.fn(),
    });
    clients.push(client);

    await expect(
      client.start(1, {
        remote: true,
        deviceId: 'mac-studio',
        callId: 'c-err',
        ...(ordinary ? {} : { botId: 'bot-1' }),
        sessionId: 'sess-1',
      }),
    ).rejects.toThrow(expected);
    expect(hasVoiceConversationLease()).toBe(false);
  });

  it('sends best-effort end when cancelled while start is in flight', async () => {
    const fake = createFakeTransport();
    let resolveStart!: (value: InvokeResultPayload) => void;
    fake.invoke.mockImplementationOnce(
      () => new Promise<InvokeResultPayload>((resolve) => { resolveStart = resolve; }),
    );
    const client = new DesktopRemoteVoiceClient({
      getTransport: () => fake.transport,
      hasDictation: () => false,
      isBusy: () => false,
      isAccountChanging: () => false,
      owner: () => 'owner-1',
      emit: vi.fn(),
    });
    clients.push(client);

    const pending = client.start(1, {
      remote: true,
      deviceId: 'mac-studio',
      callId: 'c-cancel',
      sessionId: 'sess-1',
    });
    expect(hasVoiceConversationLease()).toBe(true);

    await client.end(1, 'c-cancel');
    expect(hasVoiceConversationLease()).toBe(false);

    fake.invoke.mockResolvedValueOnce({ ok: true, result: { ok: true } });
    resolveStart({
      ok: true,
      result: {
        callId: 'c-cancel',
        inputGeneration: 0,
        mode: 'realtime',
        protocol: 'openai-realtime',
        modelName: 'Cindy Realtime',
        voice: 'marin',
      },
    });
    await expect(pending).rejects.toThrow('connection');
    await vi.waitFor(() => {
      expect(fake.invoke).toHaveBeenCalledWith('mac-studio', DL_VOICE_CALL_CHANNEL, [
        { op: 'end', callId: 'c-cancel' },
      ]);
    });
  });

  it('filters uplink through local AudioGate, coalesces PCM, and flushes before finishUtterance', async () => {
    const fake = createFakeTransport();
    const events: VoiceConversationEvent[] = [];
    let gateEmit: ((chunk: ArrayBuffer) => void) | null = null;
    let gateFiltered: (() => void) | null = null;
    let buffered: ArrayBuffer | null = null;
    const gateFinish = vi.fn(async () => {
      if (buffered && gateEmit) {
        const chunk = buffered;
        buffered = null;
        gateEmit(chunk);
      }
    });
    const gateAbort = vi.fn();
    const createAudioGate = vi.fn((onFiltered: () => void): AudioGate => {
      gateFiltered = onFiltered;
      return {
        begin: (emit) => {
          gateEmit = emit;
        },
        push: (chunk) => {
          const bytes = new Uint8Array(chunk);
          if (bytes[0] === 0xff) {
            gateFiltered?.();
            return;
          }
          if (bytes[0] === 0xee) {
            buffered = chunk;
            return;
          }
          gateEmit?.(chunk);
        },
        finish: gateFinish,
        abort: gateAbort,
      };
    });

    const client = new DesktopRemoteVoiceClient({
      getTransport: () => fake.transport,
      hasDictation: () => false,
      isBusy: () => false,
      isAccountChanging: () => false,
      owner: () => 'owner-1',
      createAudioGate,
      emit: (_sender, event) => events.push(event),
      uplinkFlushDelayMs: 60_000,
      pingIntervalMs: 60_000,
    });
    clients.push(client);

    await client.start(1, {
      remote: true,
      deviceId: 'mac-studio',
      callId: 'call-1',
      sessionId: 'sess-1',
    });
    fake.invoke.mockClear();
    fake.invoke.mockResolvedValue({ ok: true, result: { ok: true } });

    client.audio(1, 'call-1', makePcm(1600, 0xff), 1);
    expect(events).toEqual([
      { callId: 'call-1', inputGeneration: 1, event: { type: 'speaker-filtered' } },
    ]);
    expect(fake.invoke).not.toHaveBeenCalled();

    client.audio(1, 'call-1', makePcm(1600, 0x01), 0);
    expect(fake.invoke).not.toHaveBeenCalled();

    client.audio(1, 'call-1', makePcm(1600, 0x11), 1);
    client.audio(1, 'call-1', makePcm(1600, 0x22), 1);
    await vi.waitFor(() => expect(fake.invoke).toHaveBeenCalledTimes(1));
    const audioReq = fake.invoke.mock.calls[0]![2][0] as Extract<RemoteVoiceCallRequest, { op: 'audio' }>;
    expect(audioReq.op).toBe('audio');
    expect(audioReq.inputGeneration).toBe(1);
    expect(Buffer.from(audioReq.pcmBase64, 'base64').byteLength).toBe(3200);

    client.audio(1, 'call-1', makePcm(640, 0xee), 1);
    await client.finishUtterance(1, 'call-1');
    expect(gateFinish).toHaveBeenCalledTimes(1);
    expect(fake.invoke.mock.calls.map((c) => (c[2][0] as { op: string }).op)).toEqual([
      'audio',
      'audio',
      'finish-utterance',
    ]);
    await client.end(1, 'call-1');
    expect(gateAbort).toHaveBeenCalled();
  });

  it('keeps a full speaker-gate release while the first uplink send is still pending', async () => {
    const fake = createFakeTransport();
    const chunkBytes = 1_280;
    const chunkCount = 38;
    let gateEmit: ((chunk: ArrayBuffer) => void) | null = null;
    const createAudioGate = vi.fn((): AudioGate => ({
      begin: (emit) => {
        gateEmit = emit;
      },
      push: () => {
        for (let i = 0; i < chunkCount; i += 1) gateEmit?.(makePcm(chunkBytes, i + 1));
      },
      finish: async () => {},
      abort: () => {},
    }));
    const client = new DesktopRemoteVoiceClient({
      getTransport: () => fake.transport,
      hasDictation: () => false,
      isBusy: () => false,
      isAccountChanging: () => false,
      owner: () => 'owner-1',
      createAudioGate,
      emit: () => {},
      uplinkFlushDelayMs: 60_000,
      pingIntervalMs: 60_000,
    });
    clients.push(client);
    await client.start(1, { remote: true, deviceId: 'mac-studio', callId: 'call-1', sessionId: 'sess-1' });
    fake.invoke.mockClear();
    let releaseFirst: (() => void) | null = null;
    fake.invoke.mockImplementationOnce(() => new Promise((resolve) => {
      releaseFirst = () => resolve({ ok: true, result: { ok: true } });
    }));
    fake.invoke.mockResolvedValue({ ok: true, result: { ok: true } });

    client.audio(1, 'call-1', makePcm(1_280), 1);
    await vi.waitFor(() => expect(releaseFirst).not.toBeNull());
    releaseFirst!();
    await client.finishUtterance(1, 'call-1');

    const sent = fake.invoke.mock.calls
      .map((c) => c[2][0] as { op: string; pcmBase64?: string })
      .filter((req) => req.op === 'audio')
      .flatMap((req) => [...Buffer.from(req.pcmBase64!, 'base64')]);
    expect(sent.length).toBe(chunkBytes * chunkCount);
    expect(sent[0]).toBe(1);
    expect(sent.at(-1)).toBe(chunkCount);
  });

  it('waits on the uplink promise gate under fake timers and unblocks if the call ends mid-flight', async () => {
    vi.useFakeTimers();
    const fake = createFakeTransport();
    const client = new DesktopRemoteVoiceClient({
      getTransport: () => fake.transport,
      hasDictation: () => false,
      isBusy: () => false,
      isAccountChanging: () => false,
      owner: () => 'owner-1',
      emit: () => {},
      uplinkFlushDelayMs: 60_000,
      pingIntervalMs: 60_000,
    });
    clients.push(client);
    await client.start(1, { remote: true, deviceId: 'mac-studio', callId: 'call-1', sessionId: 'sess-1' });
    fake.invoke.mockClear();

    let releaseFirst!: () => void;
    fake.invoke.mockImplementationOnce(
      () => new Promise<InvokeResultPayload>((resolve) => {
        releaseFirst = () => resolve({ ok: true, result: { ok: true } });
      }),
    );
    fake.invoke.mockResolvedValue({ ok: true, result: { ok: true } });

    client.audio(1, 'call-1', makePcm(2_560, 0x01), 1);
    client.audio(1, 'call-1', makePcm(640, 0x02), 1);

    let finishDone = false;
    const finishPromise = client.finishUtterance(1, 'call-1').then(() => {
      finishDone = true;
    });
    await Promise.resolve();
    expect(finishDone).toBe(false);

    releaseFirst();
    await finishPromise;
    expect(finishDone).toBe(true);
    expect(fake.invoke.mock.calls.map((c) => (c[2][0] as { op: string }).op)).toEqual([
      'audio',
      'audio',
      'finish-utterance',
    ]);

    fake.invoke.mockClear();
    let releaseHung!: () => void;
    fake.invoke.mockImplementationOnce(
      () => new Promise<InvokeResultPayload>((resolve) => {
        releaseHung = () => resolve({ ok: true, result: { ok: true } });
      }),
    );
    fake.invoke.mockResolvedValue({ ok: true, result: { ok: true } });

    client.audio(1, 'call-1', makePcm(2_560, 0x03), 1);
    const waitingFinish = client.finishUtterance(1, 'call-1');
    await Promise.resolve();
    await client.end(1, 'call-1');
    await waitingFinish;
    expect(fake.invoke.mock.calls.map((c) => (c[2][0] as { op: string }).op)).toEqual([
      'audio',
      'end',
    ]);
    releaseHung();
    await Promise.resolve();
  });

  it.each([
    {
      label: 'non-offline timeout sends best-effort end once',
      error: { code: 'INVOKE_TIMEOUT', message: 'timed out' },
      expectedText: 'connection',
      expectEnd: true,
    },
    {
      label: 'offline error skips end',
      error: { code: 'DEVICE_OFFLINE', message: 'offline' },
      expectedText: 'host_offline',
      expectEnd: false,
    },
    {
      label: 'already-ended host skips end',
      error: { code: 'IPC_ERROR', message: 'VOICE_CALL_ENDED: call_ended' },
      expectedText: 'connection',
      expectEnd: false,
    },
  ] as const)('handles resumeFromDictation set-muted failure: $label', async ({ error, expectedText, expectEnd }) => {
    const fake = createFakeTransport();
    const emit = vi.fn();
    const client = new DesktopRemoteVoiceClient({
      getTransport: () => fake.transport,
      hasDictation: () => false,
      isBusy: () => false,
      isAccountChanging: () => false,
      owner: () => 'owner-1',
      emit,
      pingIntervalMs: 60_000,
    });
    clients.push(client);
    await client.start(1, { remote: true, deviceId: 'mac-studio', callId: 'call-1', sessionId: 'sess-1' });
    fake.invoke.mockResolvedValueOnce({ ok: true, result: { inputGeneration: 2 } });
    await client.suspendForDictation();
    fake.invoke.mockClear();
    emit.mockClear();

    fake.invoke
      .mockResolvedValueOnce({ ok: false, error })
      .mockResolvedValue({ ok: true, result: { ok: true } });

    await client.resumeFromDictation();
    await client.end(1, 'call-1');

    expect(emit).toHaveBeenCalledExactlyOnceWith(1, {
      callId: 'call-1',
      inputGeneration: 2,
      event: { type: 'error', text: expectedText },
    });
    expect(client.isBusy()).toBe(false);
    expect(hasVoiceConversationLease()).toBe(false);
    const endCalls = fake.invoke.mock.calls.filter(
      ([, , args]) => (args[0] as RemoteVoiceCallRequest).op === 'end',
    );
    expect(endCalls).toEqual(
      expectEnd ? [['mac-studio', DL_VOICE_CALL_CHANNEL, [{ op: 'end', callId: 'call-1' }]]] : [],
    );
  });

  it('demuxes realtime-audio-chunk pushes with exact sampleRate and unblocks readSpeech on interrupt', async () => {
    const fake = createFakeTransport();
    const events: VoiceConversationEvent[] = [];
    const client = new DesktopRemoteVoiceClient({
      getTransport: () => fake.transport,
      hasDictation: () => false,
      isBusy: () => false,
      isAccountChanging: () => false,
      owner: () => 'owner-1',
      emit: (_sender, event) => events.push(event),
      pingIntervalMs: 60_000,
    });
    clients.push(client);

    await client.start(1, {
      remote: true,
      deviceId: 'mac-studio',
      callId: 'call-1',
      sessionId: 'sess-1',
    });

    const chunk1 = Buffer.from([1, 2, 3, 4]).toString('base64');
    const chunk2 = Buffer.from([5, 6, 7, 8]).toString('base64');
    fake.pushEvent('mac-studio', {
      callId: 'call-1',
      event: {
        type: 'realtime-audio-chunk',
        itemId: 'item-1',
        seq: 0,
        pcmBase64: chunk1,
        sampleRate: 22_050,
        done: false,
      },
    });
    expect(events).toEqual([
      {
        callId: 'call-1',
        inputGeneration: 1,
        event: { type: 'realtime-audio', itemId: 'item-1', sampleRate: 22_050 },
      },
    ]);

    const first = await client.readSpeech(1, 'call-1', 'item-1');
    expect(Array.from(new Uint8Array(first.pcm))).toEqual([1, 2, 3, 4]);
    expect(first.done).toBe(false);

    const waitingRead = client.readSpeech(1, 'call-1', 'item-1');
    fake.pushEvent('mac-studio', {
      callId: 'call-1',
      event: {
        type: 'realtime-audio-chunk',
        itemId: 'item-1',
        seq: 1,
        pcmBase64: chunk2,
        sampleRate: 22_050,
        done: true,
      },
    });
    const second = await waitingRead;
    expect(Array.from(new Uint8Array(second.pcm))).toEqual([5, 6, 7, 8]);
    expect(second.done).toBe(true);

    fake.pushEvent('mac-studio', {
      callId: 'call-1',
      event: {
        type: 'realtime-audio-chunk',
        itemId: 'item-2',
        seq: 0,
        pcmBase64: chunk1,
        sampleRate: 24_000,
        done: false,
      },
    });
    await client.readSpeech(1, 'call-1', 'item-2');
    const blockedRead = client.readSpeech(1, 'call-1', 'item-2');
    fake.pushEvent('mac-studio', {
      callId: 'call-1',
      event: { type: 'realtime-interrupt', throughResponse: 3 },
    });
    const interrupted = await blockedRead;
    expect(interrupted).toEqual({ pcm: new ArrayBuffer(0), done: true });
    expect(events.at(-1)).toEqual({
      callId: 'call-1',
      inputGeneration: 1,
      event: { type: 'realtime-interrupt', throughResponse: 3 },
    });
  });

  it('suspends and resumes remote calls for local dictation and reacts to ACCESS_REVOKED', async () => {
    vi.useFakeTimers();
    const fake = createFakeTransport();
    const events: VoiceConversationEvent[] = [];
    const client = new DesktopRemoteVoiceClient({
      getTransport: () => fake.transport,
      hasDictation: () => false,
      isBusy: () => false,
      isAccountChanging: () => false,
      owner: () => 'owner-1',
      emit: (_sender, event) => events.push(event),
      pingIntervalMs: 1_000,
    });
    clients.push(client);

    await client.start(1, {
      remote: true,
      deviceId: 'mac-studio',
      callId: 'call-1',
      sessionId: 'sess-1',
    });

    fake.invoke.mockResolvedValueOnce({ ok: true, result: { inputGeneration: 2 } });
    expect(client.canSuspendForDictation()).toBe(true);
    expect(await client.suspendForDictation()).toBe(true);
    expect(events.at(-1)).toEqual({
      callId: 'call-1',
      inputGeneration: 2,
      event: { type: 'dictation-suspended', suspended: true },
    });

    fake.invoke.mockResolvedValueOnce({ ok: true, result: { inputGeneration: 3 } });
    await client.resumeFromDictation();
    expect(events.at(-1)).toEqual({
      callId: 'call-1',
      inputGeneration: 3,
      event: { type: 'dictation-suspended', suspended: false },
    });

    fake.invoke.mockResolvedValueOnce({ ok: true, result: { ok: true } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.invoke).toHaveBeenLastCalledWith('mac-studio', DL_VOICE_CALL_CHANNEL, [
      { op: 'ping', callId: 'call-1' },
    ]);

    fake.pushChannel('mac-studio', DEVICE_LINK_PUSH.ACCESS_REVOKED);
    expect(events.at(-1)).toEqual({
      callId: 'call-1',
      inputGeneration: 3,
      event: { type: 'error', text: 'host_offline' },
    });
    expect(client.isBusy()).toBe(false);
    expect(hasVoiceConversationLease()).toBe(false);
  });

  it.each(['ping', 'audio'] as const)('ends the call when %s reports the host is offline', async (op) => {
    vi.useFakeTimers();
    const fake = createFakeTransport();
    const emit = vi.fn();
    const gateAbort = vi.fn();
    const client = new DesktopRemoteVoiceClient({
      getTransport: () => fake.transport,
      hasDictation: () => false,
      isBusy: () => false,
      isAccountChanging: () => false,
      owner: () => 'owner-1',
      createAudioGate: () => {
        let forward: ((pcm: ArrayBuffer) => void) | undefined;
        return {
          begin: (emitPcm) => {
            forward = emitPcm;
          },
          push: (pcm) => forward?.(pcm),
          finish: async () => undefined,
          abort: gateAbort,
        };
      },
      emit,
      pingIntervalMs: 1_000,
    });
    clients.push(client);
    await client.start(1, {
      remote: true,
      deviceId: 'mac-studio',
      callId: 'call-1',
      sessionId: 'sess-1',
    });
    fake.invoke.mockResolvedValueOnce({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'offline' } });

    if (op === 'audio') client.audio(1, 'call-1', makePcm(2_560), 1);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(fake.invoke).toHaveBeenLastCalledWith('mac-studio', DL_VOICE_CALL_CHANNEL, [
      expect.objectContaining({ op, callId: 'call-1' }),
    ]);
    expect(emit).toHaveBeenCalledExactlyOnceWith(1, {
      callId: 'call-1',
      inputGeneration: 1,
      event: { type: 'error', text: 'host_offline' },
    });
    expect(gateAbort).toHaveBeenCalledTimes(1);
    expect(client.isBusy()).toBe(false);
    expect(hasVoiceConversationLease()).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fake.invoke).toHaveBeenCalledTimes(2);
  });

  it('ends after two consecutive keepalive timeouts and resets the failure count on success', async () => {
    vi.useFakeTimers();
    const fake = createFakeTransport();
    const emit = vi.fn();
    const client = new DesktopRemoteVoiceClient({
      getTransport: () => fake.transport,
      hasDictation: () => false,
      isBusy: () => false,
      isAccountChanging: () => false,
      owner: () => 'owner-1',
      emit,
      pingIntervalMs: 1_000,
    });
    clients.push(client);
    await client.start(1, {
      remote: true,
      deviceId: 'mac-studio',
      callId: 'call-1',
      sessionId: 'sess-1',
    });
    const timeout = { ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'timed out' } } as const;
    fake.invoke
      .mockResolvedValueOnce(timeout)
      .mockResolvedValueOnce({ ok: true, result: { ok: true } })
      .mockResolvedValueOnce(timeout)
      .mockResolvedValueOnce(timeout);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(client.isBusy()).toBe(true);
    expect(emit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.invoke).toHaveBeenLastCalledWith('mac-studio', DL_VOICE_CALL_CHANNEL, [
      { op: 'end', callId: 'call-1' },
    ]);
    expect(emit).toHaveBeenCalledExactlyOnceWith(1, {
      callId: 'call-1',
      inputGeneration: 1,
      event: { type: 'error', text: 'connection' },
    });
    expect(client.isBusy()).toBe(false);
    expect(hasVoiceConversationLease()).toBe(false);
  });

  it('completes a real DesktopRemoteVoiceClient <-> RemoteVoiceCallBridge loopback in realtime mode', async () => {
    const server = new WebSocketServer({ port: 0 });
    servers.push(server);
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected port');
    const upstreamMessages: Array<Record<string, unknown>> = [];
    let upstreamPeer: import('ws').WebSocket | null = null;
    server.on('connection', (ws) => {
      upstreamPeer = ws;
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data)) as Record<string, unknown>;
        upstreamMessages.push(msg);
        if (msg.type === 'session.update') {
          ws.send(JSON.stringify({
            type: 'session.updated',
            session: { ...(msg.session as Record<string, unknown>), model: 'gpt-realtime-2-2026-09-01' },
          }));
        }
      });
    });

    const hostRealtimeModel: RealtimeVoiceModel = {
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
    const fakeDialogue: CompanionCallDialogue = {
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

    let bridge!: RemoteVoiceCallBridge;
    const hostService = new VoiceConversationService({
      owner: () => 'host-owner',
      hasDictation: () => false,
      assertCompanion: async () => undefined,
      assertSession: async () => undefined,
      models: () => [],
      createDialogue: () => fakeDialogue,
      realtimeConnection: () => ({
        url: `ws://127.0.0.1:${addr.port}/v1/realtime?model=${CINDY_REALTIME_MODEL_ID}`,
        headers: {},
        protocol: 'openai-realtime',
      }),
      createProvider: async () => {
        throw new Error('sidecar unavailable in unit test');
      },
      connection: () => {
        throw new Error('unexpected');
      },
      fetch,
      emit: (sender, event) => {
        if (typeof sender === 'string') bridge.handleServiceEvent(sender, event);
      },
    });
    const hostSettings = normalizeVoiceInputSettings({
      defaultOpeningGreetingOverride: false,
    });
    bridge = new RemoteVoiceCallBridge({
      service: hostService,
      assertCompanion: async () => undefined,
      assertSession: async () => undefined,
      assertCompanionBot: async () => undefined,
      isChangingAccount: () => false,
      readPreference: (botId) => companionVoicePreference(hostSettings, botId),
      readSettings: () => hostSettings,
      writeRealtimePreference: async () => companionVoicePreference(hostSettings, 'bot-1'),
      realtimeModels: () => [hostRealtimeModel],
      idleTimeoutMs: 60_000,
    });
    bridges.push(bridge);

    const eventListeners = new Set<(deviceId: string, payload: unknown) => void>();
    const transport: DesktopRemoteVoiceTransport = {
      invoke: async (_deviceId, channel, args) => {
        expect(channel).toBe(DL_VOICE_CALL_CHANNEL);
        try {
          const result = await bridge.handleInvoke(
            'macbook-m1',
            args[0] as RemoteVoiceCallRequest,
            (pushChannel, payload) => {
              expect(pushChannel).toBe(DL_VOICE_CALL_EVENT_CHANNEL);
              for (const listener of eventListeners) {
                listener('mac-studio', payload as RemoteVoiceCallPushPayload);
              }
            },
          );
          return { ok: true, result };
        } catch (error) {
          return {
            ok: false,
            error: {
              code: 'IPC_ERROR',
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }
      },
      subscribeEvent: (listener) => {
        eventListeners.add(listener);
        return () => {
          eventListeners.delete(listener);
        };
      },
      subscribePushChannel: () => () => {},
    };

    const callerEvents: VoiceConversationEvent[] = [];
    let callerLease: string | null = null;
    const caller = new DesktopRemoteVoiceClient({
      getTransport: () => transport,
      hasDictation: () => false,
      isBusy: () => false,
      isAccountChanging: () => false,
      owner: () => 'caller-owner',
      emit: (_sender, event) => callerEvents.push(event),
      pingIntervalMs: 60_000,
      lease: {
        acquire: (id) => {
          if (callerLease) return false;
          callerLease = id;
          return true;
        },
        release: (id) => {
          if (callerLease === id) callerLease = null;
        },
      },
    });
    clients.push(caller);

    const started = await caller.start(1, {
      remote: true,
      deviceId: 'mac-studio',
      callId: 'loopback-rt',
      sessionId: 'ordinary-session-1',
      locale: 'zh-CN',
    });
    expect(started).toMatchObject({
      mode: 'realtime',
      submitRetainedText: true,
      serverModel: 'gpt-realtime-2-2026-09-01',
    });
    expect(hostService.isBusy()).toBe(true);

    caller.audio(1, 'loopback-rt', makePcm(3_200, 0x33), started.inputGeneration ?? 0);
    await vi.waitFor(() => {
      expect(upstreamMessages.some((m) => m.type === 'input_audio_buffer.append')).toBe(true);
    });

    const downlinkPcm = Buffer.from([10, 20, 30, 40, 50, 60]);
    upstreamPeer!.send(
      JSON.stringify({
        type: 'response.created',
        response: { id: 'resp-1' },
      }),
    );
    upstreamPeer!.send(
      JSON.stringify({
        type: 'response.audio.delta',
        response_id: 'resp-1',
        item_id: 'item-1',
        delta: downlinkPcm.toString('base64'),
      }),
    );
    upstreamPeer!.send(
      JSON.stringify({
        type: 'response.done',
        response: { id: 'resp-1' },
      }),
    );

    await vi.waitFor(() => {
      expect(callerEvents.some((e) => e.event.type === 'realtime-audio')).toBe(true);
    });
    const audioEvent = callerEvents.find((e) => e.event.type === 'realtime-audio')!;
    expect(audioEvent.event).toEqual({
      type: 'realtime-audio',
      itemId: 'item-1',
      sampleRate: 24_000,
    });

    const collected: number[] = [];
    for (;;) {
      const chunk = await caller.readSpeech(1, 'loopback-rt', 'item-1');
      collected.push(...new Uint8Array(chunk.pcm));
      if (chunk.done) break;
    }
    expect(collected).toEqual([10, 20, 30, 40, 50, 60]);

    await expect(caller.submitTurn(1, 'loopback-rt', 'retained-2', '继续任务')).resolves.toBe(true);
    await vi.waitFor(() => {
      expect(upstreamMessages).toContainEqual(expect.objectContaining({
        type: 'conversation.item.create',
        item: expect.objectContaining({ role: 'user', content: [{ type: 'input_text', text: '继续任务' }] }),
      }));
    });

    await caller.end(1, 'loopback-rt');
    await vi.waitFor(() => expect(hostService.isBusy()).toBe(false));
    expect(callerLease).toBeNull();
  });

  it('streams speech replies across split PCM16 samples and releases both sides after a host synthesis error', async () => {
    let asrSegmentListener: Parameters<NonNullable<AsrProvider['onSegment']>>[0] | null = null;
    const fakeAsr: AsrProvider = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined),
      appendAudio: vi.fn(),
      flushAudio: vi.fn(async () => undefined),
      onSegment: (listener) => {
        asrSegmentListener = listener;
      },
      onEvent: vi.fn(),
    };
    const ttsBytes = Uint8Array.from({ length: 70_184 }, (_, i) => i % 251);
    const fetchSpeech = vi.fn(async () =>
      new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(ttsBytes.subarray(0, 65_379));
          controller.enqueue(ttsBytes.subarray(65_379, 70_179));
          controller.enqueue(ttsBytes.subarray(70_179));
          controller.close();
        },
      }), { headers: { 'content-type': 'audio/pcm' } }),
    );
    let emitRecord: ((record: import('@cindy/maker-core').VoiceCallRecord) => void) | null = null;
    const fakeDialogue: CompanionCallDialogue = {
      start: vi.fn(async () => undefined),
      end: vi.fn(async () => undefined),
      submit: vi.fn(async (inputId: string, text: string) => {
        emitRecord?.({
          version: 1,
          callId: 'loopback-sp',
          startedAt: 1_000,
          turns: [
            { id: inputId, role: 'user', text, createdAt: 1_100, complete: true },
            {
              id: `${inputId}:reply`,
              role: 'assistant',
              text: '已收到。',
              createdAt: 1_200,
              complete: true,
            },
          ],
          handoffs: [],
        });
        return true;
      }),
      promote: vi.fn(async () => true),
      recordOpeningGreeting: vi.fn(),
    } as unknown as CompanionCallDialogue;

    let bridge!: RemoteVoiceCallBridge;
    const hostService = new VoiceConversationService({
      owner: () => 'host-owner',
      hasDictation: () => false,
      assertCompanion: async () => undefined,
      assertSession: async () => undefined,
      models: () => [
        {
          id: 'tts-1',
          name: 'TTS 1',
          providerId: 'xd',
          defaultVoice: 'alloy',
        },
      ],
      createDialogue: (_selection, emit) => {
        emitRecord = emit;
        return fakeDialogue;
      },
      createProvider: async () => fakeAsr,
      connection: () => ({
        baseUrl: 'https://speech.test/v1',
        headers: { authorization: 'Bearer secret' },
        protocol: 'openai',
      }),
      fetch: fetchSpeech,
      hasReplyHook: () => false,
      emit: (sender, event) => {
        if (typeof sender === 'string') bridge.handleServiceEvent(sender, event);
      },
    });
    const hostSettings = normalizeVoiceInputSettings({
      voiceCallMode: 'speech',
      defaultOpeningGreetingOverride: false,
    });
    bridge = new RemoteVoiceCallBridge({
      service: hostService,
      assertCompanion: async () => undefined,
      assertSession: async () => undefined,
      assertCompanionBot: async () => undefined,
      isChangingAccount: () => false,
      readPreference: (botId) => companionVoicePreference(hostSettings, botId),
      readSettings: () => hostSettings,
      writeRealtimePreference: async () => companionVoicePreference(hostSettings, 'bot-1'),
      realtimeModels: () => [],
      speechModels: () => hostService.models(),
      idleTimeoutMs: 60_000,
    });
    bridges.push(bridge);

    const frames: { seq: number; bytes: number; done: boolean }[] = [];
    const eventListeners = new Set<(deviceId: string, payload: unknown) => void>();
    const transport: DesktopRemoteVoiceTransport = {
      invoke: async (_deviceId, _channel, args) => {
        try {
          const result = await bridge.handleInvoke(
            'macbook-m1',
            args[0] as RemoteVoiceCallRequest,
            (_pushChannel, payload) => {
              const { event } = payload;
              if (event.type === 'realtime-audio-chunk') {
                frames.push({ seq: event.seq, bytes: Buffer.from(event.pcmBase64, 'base64').length, done: event.done });
              }
              for (const listener of eventListeners) {
                listener('mac-studio', payload as RemoteVoiceCallPushPayload);
              }
            },
          );
          return { ok: true, result };
        } catch (error) {
          return {
            ok: false,
            error: {
              code: 'IPC_ERROR',
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }
      },
      subscribeEvent: (listener) => {
        eventListeners.add(listener);
        return () => {
          eventListeners.delete(listener);
        };
      },
      subscribePushChannel: () => () => {},
    };
    const invoke = vi.spyOn(transport, 'invoke');

    const callerEvents: VoiceConversationEvent[] = [];
    let callerLease: string | null = null;
    const caller = new DesktopRemoteVoiceClient({
      getTransport: () => transport,
      hasDictation: () => false,
      isBusy: () => false,
      isAccountChanging: () => false,
      owner: () => 'caller-owner',
      emit: (_sender, event) => callerEvents.push(event),
      pingIntervalMs: 60_000,
      lease: {
        acquire: (id) => {
          if (callerLease) return false;
          callerLease = id;
          return true;
        },
        release: (id) => {
          if (callerLease === id) callerLease = null;
        },
      },
    });
    clients.push(caller);

    const started = await caller.start(1, {
      remote: true,
      deviceId: 'mac-studio',
      callId: 'loopback-sp',
      sessionId: 'ordinary-session-2',
    });
    expect(started).toMatchObject({ mode: 'speech', submitRetainedText: true });
    expect(await caller.submitTurn(1, 'loopback-sp', 'retained-1', '恢复保留文字')).toBe(true);
    expect(fakeDialogue.submit).toHaveBeenCalledWith('retained-1', '恢复保留文字', false);
    await vi.waitFor(() => expect(callerEvents.some((e) => e.event.type === 'realtime-audio')).toBe(true));

    const audioEvent = callerEvents.find((e) => e.event.type === 'realtime-audio')!;
    if (audioEvent.event.type !== 'realtime-audio') throw new Error('expected audio');
    expect(audioEvent.event.sampleRate).toBe(24_000);

    const received: Buffer[] = [];
    for (;;) {
      const part = await caller.readSpeech(1, 'loopback-sp', audioEvent.event.itemId);
      received.push(Buffer.from(part.pcm));
      if (part.done) break;
    }
    const pcm = Buffer.concat(received);
    expect(pcm.byteLength).toBe(ttsBytes.byteLength);
    expect(pcm.equals(ttsBytes)).toBe(true);
    expect(frames).toEqual([
      { seq: 0, bytes: 65_378, done: false },
      { seq: 1, bytes: 4_800, done: false },
      { seq: 2, bytes: 6, done: true },
    ]);
    expect(callerEvents.some((e) => e.event.type === 'call-record')).toBe(true);

    expect(hostService.isBusy()).toBe(true);
    fetchSpeech.mockResolvedValueOnce(new Response(null, { status: 500 }));
    asrSegmentListener!({ id: 'seg-2', text: '再帮我看看', final: true });
    await caller.finishUtterance(1, 'loopback-sp');

    await vi.waitFor(() => {
      expect(callerEvents.at(-1)?.event).toEqual({ type: 'error', text: 'speech' });
      expect(hostService.isBusy()).toBe(false);
    });
    expect(callerLease).toBeNull();
    await caller.end(1, 'loopback-sp');
    expect(invoke.mock.calls.filter(([, , args]) => (args[0] as RemoteVoiceCallRequest).op === 'end')).toEqual([
      ['mac-studio', DL_VOICE_CALL_CHANNEL, [{ op: 'end', callId: 'loopback-sp' }]],
    ]);
  });
});
