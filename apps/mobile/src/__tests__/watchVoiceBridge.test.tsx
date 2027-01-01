// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DL_VOICE_CALL_CHANNEL,
  DeviceLinkError,
  WOL_WAKE_CHANNEL,
  type RemoteVoiceCallPushPayload,
} from '@cindy/device-link';

const h = vi.hoisted(() => ({
  routerPush: vi.fn(),
  current: true,
  appState: 'active' as string,
  appStateListeners: new Set<(state: string) => void>(),
  pushListeners: new Set<(deviceId: string, payload: RemoteVoiceCallPushPayload) => void>(),
  disconnectListeners: new Set<(deviceId: string) => void>(),
  auth: {
    initialized: true,
    recoveringSession: false,
    isAuthenticated: true,
    user: { id: 'owner' } as { id: string } | null,
    accountGeneration: 1,
    getAccessToken: vi.fn(async () => null as string | null),
  },
  selfHostedRelay: null as { url: string; credential: string } | null,
  saved: null as string | null,
  invoke: vi.fn(),
  holdReleases: [] as ReturnType<typeof vi.fn>[],
  endWork: vi.fn(),
  createSpeakerGate: vi.fn(async () => undefined),
  startPhoneAudio: vi.fn(),
  actors: [
    {
      id: 'cindy',
      externalId: 'cindy-default',
      kind: 'bot',
      name: 'Cindy',
      homeDeviceId: 'pc',
      avatar: null as string | null,
    },
    {
      id: 'dash',
      externalId: 'bot-dash',
      kind: 'bot',
      name: 'Dash',
      homeDeviceId: 'pc-2',
      avatar: null as string | null,
    },
  ],
  devices: [
    { deviceId: 'pc', name: 'Studio Mac', online: true, remoteControlEnabled: true },
    { deviceId: 'pc-2', name: 'Mini Mac', online: true, remoteControlEnabled: true },
  ],
}));

const api = vi.hoisted(() => ({
  enabled: true,
  owner: 'owner:1:global',
  userId: 'owner',
  realm: 'global',
  current: () => h.current,
  client: {
    actors: async () => h.actors,
    cindyCompanionIds: async () => ['cindy-default'],
  },
}));

vi.mock('react-native', () => {
  class FakeAnimatedValue {
    value: number;
    constructor(v: number) { this.value = v; }
    setValue(v: number) { this.value = v; }
  }
  class FakeAnimatedValueXY {
    x: FakeAnimatedValue;
    y: FakeAnimatedValue;
    constructor(v?: { x: number; y: number }) {
      this.x = new FakeAnimatedValue(v?.x ?? 0);
      this.y = new FakeAnimatedValue(v?.y ?? 0);
    }
    setValue(v: { x: number; y: number }) {
      this.x.setValue(v.x);
      this.y.setValue(v.y);
    }
    getTranslateTransform() {
      return [{ translateX: this.x }, { translateY: this.y }];
    }
  }
  return {
    Platform: {
      OS: 'ios',
      select: (map: Record<string, unknown>) => map.ios ?? map.default,
    },
    StyleSheet: { create: (styles: unknown) => styles },
    View: ({ children }: { children?: unknown }) => children ?? null,
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    Keyboard: {
      addListener: () => ({ remove: () => undefined }),
    },
    PanResponder: {
      create: () => ({ panHandlers: {} }),
    },
    Animated: {
      Value: FakeAnimatedValue,
      ValueXY: FakeAnimatedValueXY,
      View: ({ children }: { children?: unknown }) => children ?? null,
      spring: () => ({ start: () => undefined }),
    },
    Image: { resolveAssetSource: () => null },
    AppState: {
      get currentState() {
        return h.appState;
      },
      addEventListener: (_event: string, listener: (state: string) => void) => {
        h.appStateListeners.add(listener);
        return { remove: () => h.appStateListeners.delete(listener) };
      },
    },
  };
});
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock('@/watch-voice/native', () => ({ native: null }));
vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: {} }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'watch-test-uuid' }));
vi.mock('expo-audio', () => ({
  getRecordingPermissionsAsync: vi.fn(async () => ({ granted: true })),
  requestRecordingPermissionsAsync: vi.fn(async () => ({ granted: true })),
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: h.routerPush }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'zh-CN' }, t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async () => h.saved,
    setItem: async (_key: string, value: string) => {
      h.saved = value;
    },
  },
}));
vi.mock('@/carplay/native', () => ({ native: null }));
vi.mock('@/chat/useChatServer', () => ({ useChatClient: () => api }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/device-link/selfHostedRelayRouting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/device-link/selfHostedRelayRouting')>()),
  getActiveSelfHostedRelay: () => h.selfHostedRelay,
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    invoke: h.invoke,
    presenceVersion: 0,
    lastPresenceSnapshot: null,
    getPresenceAvailability: (deviceId: string) => h.devices.find((device) => device.deviceId === deviceId)?.online ?? true,
    readDeviceList: async () => ({ devices: h.devices }),
    holdBackgroundConnection: () => {
      const release = vi.fn();
      h.holdReleases.push(release);
      return release;
    },
  }),
  subscribeRemoteVoiceCallEvent: (
    listener: (deviceId: string, payload: RemoteVoiceCallPushPayload) => void,
  ) => {
    h.pushListeners.add(listener);
    return () => h.pushListeners.delete(listener);
  },
  subscribeRemoteVoiceCallHostDisconnected: (listener: (deviceId: string) => void) => {
    h.disconnectListeners.add(listener);
    return () => h.disconnectListeners.delete(listener);
  },
}));
vi.mock('@/session/mobileRealtimeAudio', () => ({
  isMobileVoiceCallAudioSupported: () => true,
  startMobileVoiceCallAudio: h.startPhoneAudio,
}));
vi.mock('@/session/mobileSpeakerFilter', () => ({
  createMobileSpeakerGate: h.createSpeakerGate,
}));
vi.mock('@/notifications/backgroundWork', () => ({
  beginBackgroundWork: async () => ({ budgetMs: 25_000, end: h.endWork }),
}));
vi.mock('@/voice-call/MobileVoiceCallBar', () => ({ MobileVoiceCallBar: () => null }));
vi.mock('@/voice-call/MobileVoiceCallTranscriptSheet', () => ({
  MobileVoiceCallTranscriptSheet: () => null,
}));
vi.mock('@/voice-call/MobileVoiceSettingsSheet', () => ({
  MobileVoiceSettingsSheet: () => null,
}));

import { remoteSessionStore } from '@/session/remoteSessionStore';
import { MobileVoiceCallHost } from '@/voice-call/MobileVoiceCallHost';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import { samplesToPcm16Bytes } from '@/watch-voice/codec';
import { encodeBytesToBase64, type PhoneToWatchEvent } from '@/watch-voice/protocol';
import {
  MockWatchConnectivityBus,
  SimulatedAppleWatchVoiceClient,
} from '@/watch-voice/simulator';
import { watchVoiceAudioBridge } from '@/watch-voice/watchAudioHandle';
import {
  WatchVoiceBridge,
  buildWatchTranscriptItems,
} from '@/watch-voice/WatchVoiceBridge';
import type { MobileVoiceCallSnapshot } from '@/voice-call/MobileVoiceCallController';

function makeSinePcm16(sampleCount: number, amplitude: number, sampleRate = 16_000): Uint8Array {
  const samples = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude);
  }
  return samplesToPcm16Bytes(samples);
}

function lastStartedCallId(): string {
  const startCall = [...h.invoke.mock.calls]
    .reverse()
    .find(([, channel, args]) => channel === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start');
  return startCall?.[2]?.[0]?.callId ?? '';
}

async function emitDesktopPush(deviceId: string, payload: RemoteVoiceCallPushPayload) {
  await act(async () => {
    for (const listener of h.pushListeners) listener(deviceId, payload);
    await Promise.resolve();
  });
}

async function emitAppState(next: string) {
  h.appState = next;
  await act(async () => {
    for (const listener of h.appStateListeners) listener(next);
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mobileVoiceCallStore.reset();
  watchVoiceAudioBridge.resetForTests();
  h.current = true;
  h.appState = 'active';
  h.appStateListeners.clear();
  h.pushListeners.clear();
  h.disconnectListeners.clear();
  h.holdReleases = [];
  h.saved = null;
  h.selfHostedRelay = null;
  h.auth = {
    initialized: true,
    recoveringSession: false,
    isAuthenticated: true,
    user: { id: 'owner' },
    accountGeneration: 1,
    getAccessToken: vi.fn(async () => null as string | null),
  };
  remoteSessionStore.clear();
  api.enabled = true;
  h.invoke.mockImplementation(async (_deviceId, channel, args, options) => {
    options?.preSend?.();
    if (channel === 'local-db:bots:get') {
      return { id: args?.[0], status: 'active', canonicalSessionId: 'sess-cindy' };
    }
    if (channel === DL_VOICE_CALL_CHANNEL) {
      const req = args?.[0];
      if (req?.op === 'start') {
        return {
          callId: req.callId,
          inputGeneration: 1,
          protocol: 'openai-realtime',
          modelName: 'Cindy Realtime',
          voice: 'alloy',
        };
      }
      if (req?.op === 'set-muted') {
        return { inputGeneration: req.muted ? 2 : 3 };
      }
      return { ok: true };
    }
    return {};
  });
});

afterEach(() => {
  cleanup();
  mobileVoiceCallStore.reset();
  watchVoiceAudioBridge.resetForTests();
  vi.useRealTimers();
});

describe('Apple Watch <-> iPhone WatchVoiceBridge end-to-end realtime loop', () => {
  it('recovers a lost dispatch receipt without another host write and keeps explicit new tasks distinct', async () => {
    const bus = new MockWatchConnectivityBus();
    const receipts: Array<Record<string, unknown>> = [];
    bus.onWatchEvent((event) => {
      if (event.type === 'session_created') receipts.push(event);
    });
    const writes: string[] = [];
    const gate = Promise.withResolvers<void>();
    h.invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:get-new-maker-defaults') return { model: 'host-default' };
      if (channel === 'maker:create-session') {
        writes.push(args[0].id);
        return { id: args[0].id };
      }
      if (channel === 'local-db:sessions:get') {
        return { id: args[0], agentKind: 'cc', workingDir: '/repo', model: 'host-default' };
      }
      if (channel === 'maker:input:enqueue') {
        writes.push(args[1].clientId);
        await gate.promise;
        return { accepted: true };
      }
      return {};
    });
    const view = render(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
    await act(async () => {});
    const id = 'watch-11111111-2222-4333-8444-555555555555';
    const create = { type: 'create_session', deviceId: 'pc', clientRequestId: id, initialMessage: 'Inspect build' } as const;
    const check = { type: 'check_dispatch', deviceId: 'pc', clientRequestId: id } as const;
    await act(async () => {
      bus.sendCommandFromWatch(check);
      bus.sendCommandFromWatch(create);
      bus.sendCommandFromWatch(create);
    });
    expect(writes).toEqual([id, 'watch-init-' + id]);
    await act(async () => {
      bus.sendCommandFromWatch(check);
      bus.setLinkState({ reachable: false });
      gate.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(70_000);
      bus.setLinkState({ reachable: true });
      bus.sendCommandFromWatch({ ...check, deviceId: 'other' });
      bus.sendCommandFromWatch({ ...check, clientRequestId: 'unknown' });
    });
    expect(receipts).toEqual([]);
    await act(async () => {
      bus.sendCommandFromWatch(check);
      bus.sendCommandFromWatch(create);
      bus.sendCommandFromWatch(create);
    });
    expect(receipts).toHaveLength(3);
    expect(receipts[0]).toMatchObject({ ok: true, clientRequestId: id, session: { id, deviceId: 'pc' } });
    expect(receipts[1]).toEqual(receipts[0]);
    expect(receipts[2]).toEqual(receipts[0]);
    expect(writes).toEqual([id, 'watch-init-' + id]);
    const next = 'watch-22222222-2222-4333-8444-555555555555';
    await act(async () => { bus.sendCommandFromWatch({ ...create, clientRequestId: next }); });
    expect(writes).toEqual([id, 'watch-init-' + id, next, 'watch-init-' + next]);
    h.auth.accountGeneration++;
    h.auth.user = { id: 'next' };
    view.rerender(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
    await act(async () => { bus.sendCommandFromWatch(check); });
    expect(receipts).toHaveLength(4);
    expect(writes).toHaveLength(4);
  });

  it('only retries the rejected first message after a read-only status check', async () => {
    const bus = new MockWatchConnectivityBus();
    const id = 'watch-abcdef01-1234-4567-8abc-000000000001';
    const create = { type: 'create_session', deviceId: 'pc', clientRequestId: id, initialMessage: 'Test' } as const;
    const check = { type: 'check_dispatch', deviceId: 'pc', clientRequestId: id } as const;
    const receipts: boolean[] = [];
    const writes: string[] = [];
    bus.onWatchEvent((event) => {
      if (event.type === 'session_created') receipts.push(event.ok);
    });
    h.invoke.mockImplementation(async (_device, channel, args) => {
      if (channel === 'maker:get-new-maker-defaults') return { model: 'default' };
      if (channel === 'maker:create-session') {
        writes.push(args[0].id);
        return { id };
      }
      if (channel === 'local-db:sessions:get') return { id, agentKind: 'cc', workingDir: '/repo', model: 'default' };
      if (channel === 'maker:input:enqueue') {
        writes.push(args[1].clientId);
        return { accepted: writes.length > 2 };
      }
      return {};
    });
    render(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
    await act(async () => {});
    await act(async () => { bus.sendCommandFromWatch(create); });
    await act(async () => { bus.sendCommandFromWatch(check); });
    expect(receipts).toEqual([false, false]);
    expect(writes).toEqual([id, 'watch-init-' + id]);
    await act(async () => { bus.sendCommandFromWatch(create); });
    await act(async () => { bus.sendCommandFromWatch(check); });
    expect(receipts).toEqual([false, false, true, true]);
    expect(writes).toEqual([id, 'watch-init-' + id, 'watch-init-' + id]);
  });

  it('discards a delayed session lookup across sign-out without enqueueing or replaying it', async () => {
    const bus = new MockWatchConnectivityBus();
    const lookup = Promise.withResolvers<void>();
    const id = 'watch-11111111-2222-4333-8444-555555555555';
    const receipts = vi.fn();
    bus.onWatchEvent((event) => { if (event.type === 'session_created') receipts(event); });
    h.invoke.mockImplementation(async (_device, channel) => {
      if (channel === 'maker:get-new-maker-defaults') return { model: 'default' };
      if (channel === 'maker:create-session') return { id };
      if (channel === 'local-db:sessions:get') {
        await lookup.promise;
        return { id, agentKind: 'cc', workingDir: '/repo', model: 'default' };
      }
      return {};
    });
    const view = render(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
    await act(async () => {});
    await act(async () => {
      bus.sendCommandFromWatch({ type: 'create_session', clientRequestId: id, deviceId: 'pc', initialMessage: 'One' });
    });
    expect(h.invoke.mock.calls.some(([, channel]) => channel === 'local-db:sessions:get')).toBe(true);
    h.auth.isAuthenticated = false;
    view.rerender(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
    h.auth.isAuthenticated = true;
    h.auth.accountGeneration++;
    view.rerender(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
    await act(async () => { lookup.resolve(); });
    await act(async () => { bus.sendCommandFromWatch({ type: 'check_dispatch', clientRequestId: id, deviceId: 'pc' }); });
    expect(receipts).not.toHaveBeenCalled();
    expect(h.invoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue')).toBe(false);
  });

  it.each(['maker:create-session', 'maker:input:enqueue'])(
    'keeps a lost Host response unconfirmed after writing %s',
    async (stage) => {
      const bus = new MockWatchConnectivityBus();
      const id = 'watch-11111111-2222-4333-8444-555555555555';
      const create = { type: 'create_session', deviceId: 'pc', clientRequestId: id, initialMessage: 'Test' } as const;
      const receipts: Array<{ ok: boolean; error?: string }> = [];
      bus.onWatchEvent((event) => { if (event.type === 'session_created') receipts.push(event); });
      const writes: string[] = [];
      let dropped = false;
      let failRetryRead = false;
      h.invoke.mockImplementation(async (_device, channel, args, options) => {
        if (failRetryRead && (channel === 'maker:get-new-maker-defaults' || channel === 'local-db:sessions:get')) {
          throw new DeviceLinkError('NOT_CONNECTED', 'before write');
        }
        if (channel === 'maker:get-new-maker-defaults') return { model: 'default' };
        if (channel === 'local-db:sessions:get') return { id, agentKind: 'cc', workingDir: '/repo', model: 'default' };
        if (channel === 'maker:create-session' || channel === 'maker:input:enqueue') {
          writes.push(channel === 'maker:create-session' ? args[0].id : args[1].clientId);
          options.onRequestWritten();
          if (channel === stage && !dropped) {
            dropped = true;
            throw new DeviceLinkError('NOT_CONNECTED', 'link changed');
          }
          return channel === 'maker:create-session' ? { id } : { accepted: true };
        }
        return {};
      });
      render(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
      await act(async () => {});
      await act(async () => { bus.sendCommandFromWatch(create); });
      const before = [...writes];
      await act(async () => { bus.sendCommandFromWatch({ type: 'check_dispatch', clientRequestId: id, deviceId: 'pc' }); });
      expect(receipts).toMatchObject([{ ok: false, error: 'unconfirmed' }, { ok: false, error: 'unconfirmed' }]);
      expect(writes).toEqual(before);
      failRetryRead = true;
      await act(async () => { bus.sendCommandFromWatch(create); });
      await act(async () => { bus.sendCommandFromWatch({ type: 'check_dispatch', clientRequestId: id, deviceId: 'pc' }); });
      expect(receipts.slice(2)).toMatchObject([{ ok: false, error: 'unconfirmed' }, { ok: false, error: 'unconfirmed' }]);
      expect(writes).toEqual(before);
      failRetryRead = false;
      await act(async () => { bus.sendCommandFromWatch(create); });
      expect(receipts.at(-1)?.ok).toBe(true);
      expect(writes).toEqual(stage === 'maker:create-session'
        ? [id, id, 'watch-init-' + id] : [id, 'watch-init-' + id, 'watch-init-' + id]);
    },
  );

  it('reports a failed defaults read as not sent before any Host write', async () => {
    const bus = new MockWatchConnectivityBus();
    const id = 'watch-11111111-2222-4333-8444-555555555555';
    const create = { type: 'create_session', deviceId: 'pc', clientRequestId: id, initialMessage: 'Test' } as const;
    const receipts: Array<{ ok: boolean; error?: string }> = [];
    const writes: string[] = [];
    bus.onWatchEvent((event) => { if (event.type === 'session_created') receipts.push(event); });
    h.invoke.mockImplementation(async (_device, channel, args, options) => {
      if (channel === 'maker:get-new-maker-defaults') {
        const error = new DeviceLinkError('INVOKE_TIMEOUT', 'defaults timed out');
        error.inFlight = true;
        throw error;
      }
      if (channel === 'maker:create-session' || channel === 'maker:input:enqueue') {
        writes.push(channel === 'maker:create-session' ? args[0].id : args[1].clientId);
        options?.onRequestWritten?.();
        return channel === 'maker:create-session' ? { id } : { accepted: true };
      }
      return {};
    });
    render(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
    await act(async () => {});
    await act(async () => { bus.sendCommandFromWatch(create); });
    expect(writes).toEqual([]);
    expect(receipts).toEqual([expect.objectContaining({ ok: false, error: 'create_failed' })]);
  });

  it('reports a failed session lookup after create as a message failure, not unconfirmed', async () => {
    const bus = new MockWatchConnectivityBus();
    const id = 'watch-11111111-2222-4333-8444-555555555555';
    const create = { type: 'create_session', deviceId: 'pc', clientRequestId: id, initialMessage: 'Test' } as const;
    const receipts: Array<{ ok: boolean; error?: string; session?: { id: string; status?: string } }> = [];
    const writes: string[] = [];
    let lookupFailed = true;
    bus.onWatchEvent((event) => { if (event.type === 'session_created') receipts.push(event); });
    h.invoke.mockImplementation(async (_device, channel, args, options) => {
      if (channel === 'maker:get-new-maker-defaults') return { model: 'default' };
      if (channel === 'maker:create-session') {
        writes.push(args[0].id);
        options?.onRequestWritten?.();
        return { id };
      }
      if (channel === 'local-db:sessions:get') {
        if (lookupFailed) {
          const error = new DeviceLinkError('INVOKE_TIMEOUT', 'lookup timed out');
          error.inFlight = true;
          throw error;
        }
        return { id, agentKind: 'cc', workingDir: '/repo', model: 'default' };
      }
      if (channel === 'maker:input:enqueue') {
        writes.push(args[1].clientId);
        options?.onRequestWritten?.();
        return { accepted: true };
      }
      return {};
    });
    render(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
    await act(async () => {});
    await act(async () => { bus.sendCommandFromWatch(create); });
    expect(writes).toEqual([id]);
    expect(receipts).toEqual([expect.objectContaining({
      ok: false, error: 'send_failed', session: expect.objectContaining({ id, deviceId: 'pc', status: 'idle' }),
    })]);
    lookupFailed = false;
    await act(async () => { bus.sendCommandFromWatch(create); });
    expect(receipts.at(-1)).toMatchObject({ ok: true, session: { id, status: 'running' } });
    expect(writes).toEqual([id, 'watch-init-' + id]);
  });

  it('finishes an accepted dispatch when the watch becomes unreachable while reading defaults', async () => {
    const bus = new MockWatchConnectivityBus();
    const id = 'watch-11111111-2222-4333-8444-555555555555';
    const create = { type: 'create_session', deviceId: 'pc', clientRequestId: id, initialMessage: 'Inspect build' } as const;
    const check = { type: 'check_dispatch', deviceId: 'pc', clientRequestId: id } as const;
    const defaults = Promise.withResolvers<{ model: string }>();
    const receipts: Array<Record<string, unknown>> = [];
    bus.onWatchEvent((event) => { if (event.type === 'session_created') receipts.push(event); });
    const writes: string[] = [];
    h.invoke.mockImplementation(async (_device, channel, args) => {
      if (channel === 'maker:get-new-maker-defaults') return defaults.promise;
      if (channel === 'maker:create-session') {
        writes.push(args[0].id);
        return { id: args[0].id };
      }
      if (channel === 'local-db:sessions:get') {
        return { id: args[0], agentKind: 'cc', workingDir: '/repo', model: 'host-default' };
      }
      if (channel === 'maker:input:enqueue') {
        writes.push(args[1].clientId);
        return { accepted: true };
      }
      return {};
    });
    render(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
    await act(async () => {});
    await act(async () => { bus.sendCommandFromWatch(create); });
    expect(h.invoke.mock.calls.filter(([, channel]) => channel === 'maker:get-new-maker-defaults')).toHaveLength(1);
    await act(async () => {
      bus.setLinkState({ reachable: false });
      defaults.resolve({ model: 'host-default' });
    });
    expect(receipts).toEqual([]);
    expect(writes).toEqual([id, 'watch-init-' + id]);
    await act(async () => {
      bus.setLinkState({ reachable: true });
      bus.sendCommandFromWatch(check);
    });
    expect(receipts).toEqual([
      expect.objectContaining({ ok: true, clientRequestId: id, session: expect.objectContaining({ id, deviceId: 'pc' }) }),
    ]);
    expect(writes).toEqual([id, 'watch-init-' + id]);
    expect(h.invoke.mock.calls.filter(([, channel]) => channel === 'maker:get-new-maker-defaults')).toHaveLength(1);
  });

  it('finishes enqueueing the first message when the watch becomes unreachable during the session lookup', async () => {
    const bus = new MockWatchConnectivityBus();
    const id = 'watch-11111111-2222-4333-8444-555555555555';
    const create = { type: 'create_session', deviceId: 'pc', clientRequestId: id, initialMessage: 'Inspect build' } as const;
    const check = { type: 'check_dispatch', deviceId: 'pc', clientRequestId: id } as const;
    const lookup = Promise.withResolvers<void>();
    const receipts: Array<Record<string, unknown>> = [];
    bus.onWatchEvent((event) => { if (event.type === 'session_created') receipts.push(event); });
    const writes: string[] = [];
    h.invoke.mockImplementation(async (_device, channel, args) => {
      if (channel === 'maker:get-new-maker-defaults') return { model: 'host-default' };
      if (channel === 'maker:create-session') {
        writes.push(args[0].id);
        return { id: args[0].id };
      }
      if (channel === 'local-db:sessions:get') {
        await lookup.promise;
        return { id: args[0], agentKind: 'cc', workingDir: '/repo', model: 'host-default' };
      }
      if (channel === 'maker:input:enqueue') {
        writes.push(args[1].clientId);
        return { accepted: true };
      }
      return {};
    });
    render(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
    await act(async () => {});
    await act(async () => { bus.sendCommandFromWatch(create); });
    expect(writes).toEqual([id]);
    expect(h.invoke.mock.calls.some(([, channel]) => channel === 'local-db:sessions:get')).toBe(true);
    await act(async () => {
      bus.setLinkState({ reachable: false });
      lookup.resolve();
    });
    expect(receipts.filter((receipt) => receipt.ok === false)).toEqual([]);
    expect(writes).toEqual([id, 'watch-init-' + id]);
    await act(async () => {
      bus.setLinkState({ reachable: true });
      bus.sendCommandFromWatch(check);
    });
    expect(receipts).toEqual([
      expect.objectContaining({ ok: true, clientRequestId: id, session: expect.objectContaining({ id, deviceId: 'pc' }) }),
    ]);
    expect(writes.filter((written) => written === 'watch-init-' + id)).toHaveLength(1);
  });

  it('keeps a missing-model dispatch failure terminal', async () => {
    const bus = new MockWatchConnectivityBus();
    const id = 'watch-11111111-2222-4333-8444-555555555555';
    const create = { type: 'create_session', deviceId: 'pc', clientRequestId: id, initialMessage: 'Inspect build' } as const;
    const check = { type: 'check_dispatch', deviceId: 'pc', clientRequestId: id } as const;
    const receipts: Array<Record<string, unknown>> = [];
    bus.onWatchEvent((event) => { if (event.type === 'session_created') receipts.push(event); });
    const writes: string[] = [];
    h.invoke.mockImplementation(async (_device, channel, args) => {
      if (channel === 'maker:get-new-maker-defaults') return {};
      if (channel === 'maker:create-session') {
        writes.push(args[0].id);
        return { id: args[0].id };
      }
      if (channel === 'maker:input:enqueue') {
        writes.push(args[1].clientId);
        return { accepted: true };
      }
      return {};
    });
    render(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
    await act(async () => {});
    await act(async () => { bus.sendCommandFromWatch(create); });
    expect(writes).toEqual([]);
    expect(receipts).toMatchObject([{ ok: false, error: 'create_failed' }]);
    await act(async () => { bus.sendCommandFromWatch(check); });
    expect(receipts).toMatchObject([
      { ok: false, error: 'create_failed' },
      { ok: false, error: 'create_failed' },
    ]);
    expect(writes).toEqual([]);
  });

  it.each(['hangup', 'timeout'] as const)('settles a pending Watch dial on %s and ignores late work', async (outcome) => {
    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    const profile = { id: 'cindy', status: 'active', canonicalSessionId: 'sess-cindy' };
    const lookup = Promise.withResolvers<typeof profile>();
    const invoke = h.invoke.getMockImplementation()!;
    let stalled = false;
    h.invoke.mockImplementation((deviceId, channel, args, options) => {
      if (!stalled && channel === 'local-db:bots:get') {
        stalled = true;
        return lookup.promise;
      }
      return invoke(deviceId, channel, args, options);
    });
    render(<><MobileVoiceCallHost /><WatchVoiceBridge nativeModule={bus.phoneNativeModule} /></>);
    const watch = new SimulatedAppleWatchVoiceClient(bus);
    const startIds: string[] = [];
    const commands = bus.phoneNativeModule.addListener('command', (command) => {
      if (command.type === 'start_call' && typeof command.startRequestId === 'string') {
        startIds.push(command.startRequestId);
      }
    });

    await vi.waitFor(() => expect(watch.getState().selectedCompanionId).toBe('cindy'));
    await act(async () => { watch.startCall({ audioMode: 'watch_audio' }); });
    await vi.waitFor(() => expect(stalled).toBe(true));
    expect(watch.getState().callId).toBeNull();
    await act(async () => {
      if (outcome === 'hangup') {
        watch.endCall();
      } else {
        await vi.advanceTimersByTimeAsync(25_000);
      }
    });
    const expectedPhase = outcome === 'timeout' ? 'error' : 'idle';
    expect(watch.getState().phase).toBe(expectedPhase);
    expect(watch.getState().error).toBe(outcome === 'timeout' ? 'connection' : null);
    expect(h.endWork).toHaveBeenCalledTimes(1);

    await act(async () => { lookup.resolve(profile); });
    expect(watch.getState().phase).toBe(expectedPhase);
    expect(mobileVoiceCallStore.getState().target).toBeNull();
    expect(lastStartedCallId()).toBe('');

    await act(async () => { watch.startCall({ audioMode: 'watch_audio' }); });
    await vi.waitFor(() => expect(watch.getState().phase).toBe('listening'));
    await act(async () => {
      bus.sendCommandFromWatch({ type: 'cancel_start', startRequestId: startIds[0]! });
    });
    expect(watch.getState().phase).toBe('listening');
    expect(watch.getState().callId).toBe(lastStartedCallId());
    commands.remove();
    watch.dispose();
  });

  it.each(['handshake', 'audio setup'] as const)('ends the owned phone and Desktop call when the Watch dial expires during %s', async (stage) => {
    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    const handshake = Promise.withResolvers<unknown>();
    const audioSetup = Promise.withResolvers<undefined>();
    const invoke = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation((deviceId, channel, args, options) => {
      if (stage === 'handshake' && channel === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start') {
        return handshake.promise;
      }
      return invoke(deviceId, channel, args, options);
    });
    if (stage === 'audio setup') h.createSpeakerGate.mockReturnValueOnce(audioSetup.promise);
    render(<><MobileVoiceCallHost /><WatchVoiceBridge nativeModule={bus.phoneNativeModule} /></>);
    const watch = new SimulatedAppleWatchVoiceClient(bus);
    await vi.waitFor(() => expect(watch.getState().selectedCompanionId).toBe('cindy'));
    await act(async () => { watch.startCall({ audioMode: 'watch_audio' }); });
    await vi.waitFor(() => expect(lastStartedCallId()).not.toBe(''));
    if (stage === 'audio setup') {
      await vi.waitFor(() => expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('microphone'));
    }
    const callId = lastStartedCallId();
    expect(mobileVoiceCallStore.getState().target?.origin).toBe('watch');

    await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
    expect(watch.getState()).toMatchObject({ phase: 'error', error: 'connection' });
    expect(mobileVoiceCallStore.getState().target).toBeNull();
    expect(h.invoke).toHaveBeenCalledWith('pc', DL_VOICE_CALL_CHANNEL, [{ op: 'end', callId }], expect.anything());

    await act(async () => {
      handshake.resolve({ callId, inputGeneration: 1, modelName: 'Cindy Realtime', voice: 'alloy' });
      audioSetup.resolve(undefined);
    });
    expect(watch.getState()).toMatchObject({ phase: 'error', callId: null });
    expect(mobileVoiceCallStore.getState().target).toBeNull();
    watch.dispose();
  });

  it('streams continuous Watch speech, plays Desktop downlink audio, survives iPhone lock, and handles acoustic barge-in with playedMs', async () => {
    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    render(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge nativeModule={bus.phoneNativeModule} unreachableGraceMs={12_000} />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const watch = new SimulatedAppleWatchVoiceClient(bus, {
      chunkerOptions: { route: 'watch_speaker', frameMs: 80, attackMs: 120 },
      jitterBufferOptions: { prebufferMs: 80 },
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(watch.getState().companions.map((c) => c.id)).toEqual(['cindy', 'dash']);
    expect(watch.getState().selectedCompanionId).toBe('cindy');

    await act(async () => {
      watch.startCall({ audioMode: 'watch_audio' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.getState().phase).toBe('listening'));
    expect(h.startPhoneAudio).not.toHaveBeenCalled();

    const callId = lastStartedCallId();
    expect(callId).toBeTruthy();
    expect(watch.getState().callId).toBe(callId);

    await emitAppState('background');
    expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('listening');
    expect(watch.getState().phase).toBe('listening');

    const speech80ms = makeSinePcm16(1_280, 3_200, 16_000);
    await act(async () => {
      watch.feedMicrophonePcm16(speech80ms);
      watch.feedMicrophonePcm16(speech80ms);
      await Promise.resolve();
    });
    const audioInvokes = h.invoke.mock.calls.filter(
      ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'audio',
    );
    expect(audioInvokes.length).toBeGreaterThanOrEqual(1);
    expect(audioInvokes[0]?.[3]).toEqual(expect.objectContaining({ background: true, noResultCache: true }));
    expect(watch.sentUplinkFrames[0]?.codec).toBe('ima_adpcm');

    const downlink24k100ms = encodeBytesToBase64(makeSinePcm16(2_400, 2_800, 24_000));
    await emitDesktopPush('pc', {
      callId,
      event: {
        type: 'realtime-audio-chunk',
        itemId: 'resp-1',
        seq: 0,
        pcmBase64: downlink24k100ms,
        sampleRate: 24_000,
        done: false,
      },
    });
    await act(async () => {
      expect(watch.drainPlayback(1)).toBe(1);
      await Promise.resolve();
    });
    expect(watch.getState().phase).toBe('speaking');
    expect(watch.getState().activePlaybackItemId).toBe('resp-1');
    expect(watch.getState().activePlaybackPlayedMs).toBe(100);
    expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('speaking');

    const loudInterrupt80ms = makeSinePcm16(1_280, 4_200, 16_000);
    await act(async () => {
      watch.feedMicrophonePcm16(loudInterrupt80ms);
      watch.feedMicrophonePcm16(loudInterrupt80ms);
      watch.feedMicrophonePcm16(loudInterrupt80ms);
      await Promise.resolve();
    });
    expect(watch.getState().phase).toBe('listening');
    const interruptInvoke = h.invoke.mock.calls.find(
      ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'interrupt',
    );
    expect(interruptInvoke?.[2]?.[0]).toEqual({
      op: 'interrupt',
      callId,
      position: { itemId: 'resp-1', playedMs: 100 },
    });

    const staleGenBefore = watch.getDroppedStaleDownlinkCount();
    await act(async () => {
      bus.phoneNativeModule.sendAudioFrame(
        encodeBytesToBase64(
          (await import('@/watch-voice/protocol')).encodeWatchAudioFrame({
            direction: 'downlink',
            codec: 'pcm16',
            flags: 0,
            sampleRate: 16_000,
            seq: 99,
            generation: 1,
            timestampMs: 500,
            itemId: 'resp-1',
            payload: speech80ms,
          }),
        ),
      );
      await Promise.resolve();
    });
    expect(watch.getDroppedStaleDownlinkCount()).toBe(staleGenBefore + 1);

    await act(async () => {
      watch.endCall();
      await Promise.resolve();
    });
    expect(
      h.invoke.mock.calls.some(
        ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'end' && args?.[0]?.callId === callId,
      ),
    ).toBe(true);
    expect(mobileVoiceCallStore.getState().target).toBeNull();
    expect(h.holdReleases.every((release) => release.mock.calls.length === 1)).toBe(true);
    watch.dispose();
  });

  it('keeps streaming watch call_state level updates for level-only store changes', async () => {
    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    render(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge nativeModule={bus.phoneNativeModule} unreachableGraceMs={12_000} />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const watch = new SimulatedAppleWatchVoiceClient(bus, {
      chunkerOptions: { route: 'watch_speaker', frameMs: 80, attackMs: 120 },
      jitterBufferOptions: { prebufferMs: 80 },
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      watch.startCall({ audioMode: 'watch_audio' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.getState().phase).toBe('listening'));

    const callState = mobileVoiceCallStore.getState();
    expect(callState.target?.origin).toBe('watch');

    const sendEventSpy = vi.spyOn(bus.phoneNativeModule, 'sendEvent');
    const generalListener = vi.fn();
    const unsubGeneral = mobileVoiceCallStore.subscribe(generalListener);

    await act(async () => {
      mobileVoiceCallStore.setTargetAndSnapshot(callState.target, {
        ...callState.snapshot,
        level: 0.83,
      });
      await Promise.resolve();
    });

    expect(generalListener).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(watch.getState().level).toBe(0.83));
    const levelCallStates = sendEventSpy.mock.calls.filter(
      ([payload]) => (payload as { type?: string } | undefined)?.type === 'call_state',
    );
    expect(levelCallStates.length).toBeGreaterThanOrEqual(1);
    expect(
      (levelCallStates.at(-1)?.[0] as { call: { level: number } }).call.level,
    ).toBe(0.83);
    unsubGeneral();
    sendEventSpy.mockRestore();
    watch.dispose();
  });

  it('recovers from Desktop realtime reconnect and tears down Desktop session if Watch stays away past grace window', async () => {
    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    render(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge nativeModule={bus.phoneNativeModule} unreachableGraceMs={4_000} />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    const watch = new SimulatedAppleWatchVoiceClient(bus, {
      machineConfig: { phoneReconnectGraceMs: 4_000 },
    });
    await act(async () => {
      watch.startCall({ audioMode: 'watch_audio' });
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.getState().phase).toBe('listening'));
    const callId = lastStartedCallId();

    await emitDesktopPush('pc', {
      callId,
      event: { type: 'realtime-reconnecting', attempt: 1, maxAttempts: 3 },
    });
    expect(watch.getState().phase).toBe('reconnecting');
    expect(watch.getState().reconnecting).toEqual({ attempt: 1, maxAttempts: 3, source: 'realtime' });

    await emitDesktopPush('pc', {
      callId,
      event: { type: 'realtime-reconnected' },
    });
    expect(watch.getState().phase).toBe('listening');

    await act(async () => {
      bus.setLinkState({ phoneAway: true });
      await Promise.resolve();
    });
    expect(watch.getState().phase).toBe('reconnecting');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_500);
    });
    expect(watch.getState().phase).toBe('paused');
    expect(watch.getState().error).toBe('phone_away');
    expect(
      h.invoke.mock.calls.some(
        ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'end' && args?.[0]?.callId === callId,
      ),
    ).toBe(true);
    watch.dispose();
  });

  it('degrades cleanly on older Desktop hosts (CHANNEL_NOT_ALLOWED) and older iOS binaries (nativeModule=null)', async () => {
    const legacy = render(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge nativeModule={null} />
      </>,
    );
    expect(mobileVoiceCallStore.getState().watchConnected).toBe(false);
    legacy.unmount();

    h.invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'local-db:bots:get') {
        return { id: args?.[0], status: 'active', canonicalSessionId: 'sess-cindy' };
      }
      if (channel === DL_VOICE_CALL_CHANNEL) {
        throw Object.assign(new Error('CHANNEL_NOT_ALLOWED'), { code: 'CHANNEL_NOT_ALLOWED' });
      }
      return {};
    });

    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    render(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge nativeModule={bus.phoneNativeModule} />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    const watch = new SimulatedAppleWatchVoiceClient(bus);
    await act(async () => {
      watch.startCall({ audioMode: 'watch_audio' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.getState().phase).toBe('error'));
    expect(watch.getState().error).toBe('unsupported_host');
    watch.dispose();
  });

  it('syncs sessions, creates/opens/replies to sessions, enforces permission approval security + dedupe, updates voice settings, and syncs/revokes standalone Keychain auth', async () => {
    const expSec = Math.floor((Date.now() + 60 * 60_000) / 1_000);
    const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: 'owner', exp: expSec })).toString('base64url')}.sig`;
    h.auth.isAuthenticated = true;
    h.auth.user = { id: 'owner' };
    h.auth.getAccessToken.mockResolvedValue(fakeJwt);
    h.selfHostedRelay = null;

    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('pc', 'Studio Mac', [
      {
        id: 'sess-task-1',
        userId: 'owner',
        title: 'Release Watch V2',
        workingDir: '/repo',
        workspaceKind: 'project',
        model: 'claude-sonnet',
        effort: 'medium',
        permissionMode: 'default',
        fastMode: false,
        status: 'active',
        agentKind: 'cc',
        preview: 'Ready to run release script',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as any,
    ]);
    const normalPending = {
      request: {
        kind: 'permission',
        requestId: 'req-allow-session',
        toolName: 'Bash',
        input: { command: 'git status' },
        suggestions: [{ destination: 'session', rule: 'Bash(git status)' }],
      },
    };
    const highRiskPending = {
      request: {
        kind: 'permission',
        requestId: 'req-high-risk',
        toolName: 'Bash',
        input: { command: 'rm -rf /tmp/build' },
        suggestions: [{ destination: 'session', rule: 'Bash(rm -rf *)' }],
      },
    };
    let livePending: any[] = [normalPending, highRiskPending];
    remoteSessionStore.setPendingInteractions('sess-task-1', livePending, { deviceId: 'pc' });

    const resolvedCalls: Array<{ requestId: string; decision: any }> = [];
    let voiceSelection: any = null;
    let dictated = false;
    let answered = false;
    let holdHistory: Promise<void> | undefined;
    h.invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:get-pending-interactions') return livePending;
      if (channel === 'maker:resolve-interaction') {
        const [requestId, decision] = args as [string, any];
        resolvedCalls.push({ requestId, decision });
        livePending = livePending.filter((item) => item.request.requestId !== requestId);
        return { accepted: true };
      }
      if (channel === 'maker:create-session') {
        const opts = args?.[0];
        if (opts?.agentKind !== 'codex' || opts.model !== 'host-default-model') {
          throw new Error('Host requires a valid engine and model');
        }
        return { sessionId: opts.id, workDir: '/new-task' };
      }
      if (channel === 'maker:get-new-maker-defaults') {
        return args?.[0] === 'codex'
          ? { selectedAgentKind: 'codex', model: 'host-default-model', providerId: 'host-provider' }
          : { selectedAgentKind: 'codex', model: 'unselected-model' };
      }
      if (channel === 'local-db:sessions:get') {
        return {
          id: args?.[0], agentKind: 'codex', model: 'host-task-model',
          workingDir: '/repo', providerId: 'host-provider', sdkSessionId: 'sdk-thread',
        };
      }
      if (channel === 'maker:input:enqueue') {
        const item = args?.[1];
        if (typeof item?.persistedContent !== 'string' || !item.chatMessage || item.createOpts?.agentKind !== 'codex') {
          throw new Error('Host rejected incomplete queue payload');
        }
        if (item.clientId === 'watch-init-cr-rejected') throw new Error('Host refused the input');
        if (item.clientId === 'msg-1') dictated = true;
        return { ok: true };
      }
      if (channel === 'local-db:messages:list') {
        const history = Array.from({ length: 8 }, (_, index) => ({
          id: 'msg-history-' + (8 - index),
          role: index % 2 ? 'user' : 'assistant',
          content: 'Message ' + (8 - index),
          createdAt: '2026-12-02T06:00:00.000Z',
          rowid: 8 - index,
        }));
        if (dictated) history.unshift({ id: 'dictated', role: 'user', content: 'Ship it', createdAt: '2026-12-02T06:00:01.000Z', rowid: 9 });
        if (answered) history.unshift({ id: 'answer', role: 'assistant', content: 'Shipped', createdAt: '2026-12-02T06:00:02.000Z', rowid: 10 });
        await holdHistory;
        return history.slice(0, 8);
      }
      if (channel === DL_VOICE_CALL_CHANNEL) {
        const req = args?.[0] as any;
        if (req?.op === 'get-settings' || req?.op === 'set-settings') {
          if (req.op === 'set-settings') voiceSelection = req.selection;
          return {
            models: [
              {
                id: 'cindy/realtime',
                name: 'Cindy Realtime',
                providerId: 'xd',
                providerName: 'Cindy AI',
                protocol: 'openai-realtime',
                protocolLocked: true,
                systemVoices: [
                  { id: 'marin', name: 'Marin' },
                  { id: 'cedar', name: 'Cedar' },
                ],
              },
            ],
            selection: voiceSelection,
            previousSelection: null,
            resolvedDefault: {
              mode: 'realtime',
              providerId: 'xd',
              modelId: 'cindy/realtime',
              voice: 'marin',
              protocol: 'openai-realtime',
            },
          };
        }
      }
      return {};
    });

    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    const view = render(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge
          nativeModule={bus.phoneNativeModule}
          standaloneRelayWsUrl="wss://relay.cindy.test/api/device-link/ws"
        />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const watch = new SimulatedAppleWatchVoiceClient(bus);
    await vi.waitFor(() => expect(watch.getState().sessions.length).toBe(1));
    expect(watch.getState().sessions[0]?.status).toBe('waiting_approval');
    expect(watch.getState().approvals).toHaveLength(2);
    await vi.waitFor(() =>
      expect(watch.standaloneAuth.getValidBundle()?.accessToken).toBe(fakeJwt),
    );
    expect(watch.standaloneAuth.getValidBundle()?.relayWsUrl).toBe(
      'wss://relay.cindy.test/api/device-link/ws',
    );

    const riskCard = watch.getState().approvals.find((a) => a.requestId === 'req-high-risk');
    expect(riskCard?.canAlwaysAllow).toBe(false);
    expect(riskCard?.riskSummary).toBeTruthy();

    const normalCommand = { deviceId: 'pc', sessionId: 'sess-task-1', requestId: 'req-allow-session' } as const;
    expect(watch.getState().approvals.find((item) => item.requestId === normalCommand.requestId))
      .toMatchObject({ canAlwaysAllow: false, requiresPhone: false });
    for (const forged of [
      { ...normalCommand, decision: 'always_allow' },
      { ...normalCommand, deviceId: 'pc-2', decision: 'allow_once' },
      { ...normalCommand, sessionId: 'unknown', decision: 'allow_once' },
    ] as const) {
      await act(async () => { bus.sendCommandFromWatch({ type: 'resolve_approval', ...forged }); });
    }
    expect(resolvedCalls).toHaveLength(0);
    await act(async () => {
      watch.resolveApproval({ ...normalCommand, decision: 'allow_once' });
      watch.resolveApproval({ ...normalCommand, decision: 'allow_once' });
    });
    await vi.waitFor(() => expect(resolvedCalls).toHaveLength(1));
    expect(resolvedCalls[0]?.decision).toEqual({ kind: 'permission', behavior: 'allow' });

    await act(async () => {
      watch.resolveApproval({
        deviceId: 'pc',
        sessionId: 'sess-task-1',
        requestId: 'req-high-risk',
        decision: 'always_allow',
      });
      await Promise.resolve();
    });
    expect(resolvedCalls).toHaveLength(1);
    const riskCommand = { type: 'resolve_approval', deviceId: 'pc', sessionId: 'sess-task-1', requestId: 'req-high-risk' } as const;
    const outcomes: string[] = [];
    const stopOutcomes = bus.onWatchEvent((event) => {
      if (event.type === 'approval_result') outcomes.push(event.outcome);
    });
    await act(async () => { bus.sendCommandFromWatch({ ...riskCommand, decision: 'allow_once' }); });
    await vi.waitFor(() => expect(outcomes).toEqual(['failed']));
    expect(resolvedCalls).toHaveLength(1);
    await act(async () => { bus.sendCommandFromWatch({ ...riskCommand, decision: 'deny' }); });
    await vi.waitFor(() => expect(resolvedCalls[1]?.decision).toMatchObject({ behavior: 'deny' }));
    stopOutcomes();
    await vi.waitFor(() => expect(watch.getState().approvals).toHaveLength(0));

    await act(async () => {
      watch.createSession({ clientRequestId: 'cr-1', title: 'Quick Note', initialMessage: 'Hello from wrist' });
      bus.sendCommandFromWatch({ type: 'open_session', deviceId: 'pc', sessionId: 'sess-task-1', focusId: 'watch-detail' });
    });
    await vi.waitFor(() => expect(watch.getState().activeSessionDetail?.messages.slice(-4).map((message) => message.id))
      .toEqual(['msg-history-5', 'msg-history-6', 'msg-history-7', 'msg-history-8']));
    await act(async () => {
      watch.sendSessionMessage({ deviceId: 'pc', sessionId: 'sess-task-1', text: 'Ship it', clientId: 'msg-1' });
      watch.sendSessionMessage({ deviceId: 'pc', sessionId: 'sess-task-1', text: 'Ship it', clientId: 'msg-1' });
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.getState().activeSessionDetail?.messages.at(-1)?.id).toBe('dictated'));
    await act(async () => {
      answered = true;
      remoteSessionStore.applySessionPatch('pc', 'sess-task-1', { lastTurnEndedAt: 1000 });
    });
    await vi.waitFor(() => expect(watch.getState().activeSessionDetail?.messages.at(-1)?.id).toBe('answer'));
    const historyReads = () => h.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:list').length;
    const readsBeforeSlowRefresh = historyReads();
    const slowHistory = Promise.withResolvers<void>();
    holdHistory = slowHistory.promise;
    await act(async () => {
      answered = false;
      remoteSessionStore.applySessionPatch('pc', 'sess-task-1', { lastTurnEndedAt: 2000 });
      remoteSessionStore.applySessionPatch('pc', 'sess-task-1', { lastTurnEndedAt: 3000 });
    });
    expect(historyReads()).toBe(readsBeforeSlowRefresh + 1);
    await act(async () => {
      bus.sendCommandFromWatch({ type: 'close_session', focusId: 'watch-detail' });
      remoteSessionStore.applySessionPatch('pc', 'sess-task-1', { lastTurnEndedAt: 4000 });
      holdHistory = undefined;
      slowHistory.resolve();
    });
    expect(historyReads()).toBe(readsBeforeSlowRefresh + 1);
    expect(watch.getState().activeSessionDetail?.messages.at(-1)?.id).toBe('answer');
    await vi.waitFor(() => expect(watch.getState().sessions).toContainEqual(expect.objectContaining({
      title: 'Quick Note', preview: 'Hello from wrist', status: 'running',
    })));
    expect(h.invoke).toHaveBeenCalledWith('pc', 'maker:input:enqueue', ['sess-task-1', expect.objectContaining({
      clientId: 'msg-1',
      chatMessage: expect.objectContaining({ role: 'user', content: 'Ship it' }),
      createOpts: expect.objectContaining({
        agentKind: 'codex', model: 'host-task-model', providerId: 'host-provider', resumeSessionId: 'sdk-thread',
      }),
    })], { background: true });
    expect(
      h.invoke.mock.calls.filter(
        ([, ch, args]) => ch === 'maker:input:enqueue' && (args?.[1] as any)?.clientId === 'msg-1',
      ),
    ).toHaveLength(1);

    const observeMessageResult = vi.fn();
    const unsubscribe = bus.onWatchEvent((event) => {
      if (event.type === 'session_message_result') observeMessageResult(event);
    });
    await act(async () => {
      watch.createSession({ clientRequestId: 'cr-rejected', title: 'Unsent Note', initialMessage: 'Not accepted' });
    });
    await vi.waitFor(() => expect(observeMessageResult).toHaveBeenCalledWith(expect.objectContaining({
      clientId: 'watch-init-cr-rejected', ok: false,
    })));
    expect(watch.getState().sessions).toContainEqual(expect.objectContaining({
      title: 'Unsent Note', preview: '', status: 'idle',
    }));
    unsubscribe();

    await act(async () => {
      watch.requestVoiceSettings('cindy');
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.getState().voiceSettings?.models.length).toBe(1));
    await act(async () => {
      watch.updateVoiceSettings(
        {
          providerId: 'xd',
          modelId: 'cindy/realtime',
          voice: 'cedar',
          protocol: 'openai-realtime',
          speed: 1.25,
        },
        'cindy',
      );
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.getState().voiceSettings?.selection?.speed).toBe(1.25));
    expect(watch.getState().voiceSettings?.selection?.voice).toBe('cedar');

    h.selfHostedRelay = { url: 'wss://self-hosted.example.com/ws', credential: 'self-hosted-cert' };
    await act(async () => {
      watch.requestStandaloneAuthSync();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.standaloneAuth.getBundle()).toBeNull());
    expect(
      watch.receivedEvents.some(
        (ev) => ev.type === 'standalone_auth_revoke' && ev.reason === 'self_hosted_relay',
      ),
    ).toBe(true);
    h.selfHostedRelay = null;
    await act(async () => {
      watch.requestStandaloneAuthSync();
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(watch.standaloneAuth.getValidBundle()?.accessToken).toBe(fakeJwt),
    );

    bus.setLinkState({ phoneAway: true, reachable: false });
    api.enabled = false;
    h.auth.isAuthenticated = false;
    h.auth.user = null;
    h.auth.accountGeneration += 1;
    view.rerender(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge
          nativeModule={bus.phoneNativeModule}
          standaloneRelayWsUrl="wss://relay.cindy.test/api/device-link/ws"
        />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    bus.setLinkState({ phoneAway: false, reachable: true });
    expect(watch.standaloneAuth.getBundle()).toBeNull();
    expect(watch.standaloneAuth.getStatus().provisioned).toBe(false);

    api.enabled = true;
    h.auth.isAuthenticated = true;
    h.auth.user = { id: 'owner' };
    h.auth.getAccessToken.mockResolvedValue(null);
    remoteSessionStore.clear();
    watch.dispose();
  });

  it('keeps the watch credential in step with sign-in state, account, and companion list', async () => {
    const jwt = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 3_600 })).toString('base64url')}.s`;
    h.auth.getAccessToken.mockResolvedValue(jwt);
    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    const events: PhoneToWatchEvent[] = [];
    bus.onWatchEvent((event) => { events.push(event); });
    const bridge = () => (
      <WatchVoiceBridge nativeModule={bus.phoneNativeModule} standaloneRelayWsUrl="wss://relay.cindy.test/api/device-link/ws" />
    );
    const revokes = () => events.filter((event) => event.type === 'standalone_auth_revoke');
    const bundles = () => events.flatMap((event) => event.type === 'standalone_auth_sync' ? [event.bundle] : []);

    h.auth.initialized = false;
    h.auth.isAuthenticated = false;
    h.auth.user = null;
    const view = render(bridge());
    await act(async () => { await Promise.resolve(); });
    expect(revokes()).toEqual([]);

    h.auth.initialized = true;
    view.rerender(bridge());
    await vi.waitFor(() => expect(revokes().at(-1)).toEqual({ type: 'standalone_auth_revoke', reason: 'logout' }));
    expect(bundles()).toEqual([]);

    h.auth.isAuthenticated = true;
    h.auth.user = { id: 'owner' };
    view.rerender(bridge());
    await vi.waitFor(() => expect(bundles().at(-1)).toMatchObject({ accountId: 'owner' }));
    await vi.waitFor(() => expect(bundles().at(-1)?.companions.length).toBeGreaterThan(0));

    h.auth.user = { id: 'second' };
    h.auth.accountGeneration += 1;
    view.rerender(bridge());
    await vi.waitFor(() => expect(revokes().at(-1)).toEqual({ type: 'standalone_auth_revoke', reason: 'logout', accountId: 'owner' }));

    view.unmount();
    h.auth.user = { id: 'owner' };
    h.auth.getAccessToken.mockResolvedValue(null);
  });

  it('answers a question, wakes a sleeping computer, and opens a task on the phone only while it is in use', async () => {
    const question = { request: {
      kind: 'ask_user_question', requestId: 'ask-1',
      questions: [{ question: 'Which color fits?', options: [{ label: 'Blue' }, { label: 'Green' }] }],
    } };
    let pending: any[] = [question];
    const resolved: unknown[] = [];
    const wakes: unknown[] = [];
    const devices = h.devices;
    h.devices = [devices[0]!, { ...devices[1]!, online: false }];
    remoteSessionStore.setDeviceSessions('pc', 'Studio Mac', [{
      id: 'sess-ask', userId: 'owner', title: 'Design', workingDir: '/repo', model: 'm', status: 'active',
      agentKind: 'cc', createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z',
    } as any]);
    remoteSessionStore.setPendingInteractions('sess-ask', pending as any, { deviceId: 'pc' });
    h.invoke.mockImplementation(async (deviceId, channel, args) => {
      if (channel === 'maker:get-pending-interactions') return pending;
      if (channel === 'maker:resolve-interaction') {
        resolved.push(args);
        pending = [];
        return { accepted: true };
      }
      if (channel === WOL_WAKE_CHANNEL) {
        if (args?.[0]?.op === 'probe') {
          return { version: 1, selfSubnets: ['192.168.1.0/24'], remotePowerEnabled: true, wakeableTargets: [{ deviceId: 'pc-2', subnetCidrs: ['192.168.1.0/24'] }] };
        }
        wakes.push([deviceId, args?.[0]]);
        return { targetDeviceId: 'pc-2', proxyDeviceId: deviceId, packetsSent: 3, alreadyOnline: false };
      }
      return {};
    });
    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    const events: PhoneToWatchEvent[] = [];
    bus.onWatchEvent((event) => { events.push(event); });
    render(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
    const last = <T extends PhoneToWatchEvent['type']>(type: T) =>
      events.filter((event): event is Extract<PhoneToWatchEvent, { type: T }> => event.type === type).at(-1);

    await vi.waitFor(() => expect(last('snapshot')).toMatchObject({
      accountId: 'owner',
      sessions: [{ id: 'sess-ask', status: 'waiting_approval', pendingQuestionCount: 1 }],
      questions: [{ requestId: 'ask-1', options: ['Blue', 'Green'], requiresPhone: false }],
    }));
    await vi.waitFor(() => expect(last('hosts_update')?.hosts).toContainEqual(
      { deviceId: 'pc-2', name: 'Mini Mac', online: false, canWake: true },
    ));

    const answer = { type: 'answer_question', deviceId: 'pc', sessionId: 'sess-ask', requestId: 'ask-1', option: 'Green' } as const;
    for (const other of [
      { ...answer, deviceId: 'pc-2' }, { ...answer, sessionId: 'wrong' }, { ...answer, option: 'Red' },
    ]) {
      await act(async () => { bus.sendCommandFromWatch(other); });
      expect(last('question_result')?.outcome).toBe('failed');
    }
    pending = [{ request: { ...question.request, questions: [{ ...question.request.questions[0], question: 'Which background?' }] } }];
    await act(async () => { bus.sendCommandFromWatch(answer); });
    expect(last('question_result')?.outcome).toBe('failed');
    expect(resolved).toEqual([]);
    pending = [question];
    await act(async () => {
      bus.sendCommandFromWatch(answer);
      bus.sendCommandFromWatch(answer);
    });
    await vi.waitFor(() => expect(last('question_result')?.outcome).toBe('resolved'));
    expect(resolved).toEqual([['ask-1', expect.objectContaining({ answers: { 'Which color fits?': 'Green' } })]]);
    expect(last('question_update')?.questions).toEqual([]);

    await act(async () => { bus.sendCommandFromWatch({ type: 'wake_host', deviceId: 'pc-2' }); });
    await vi.waitFor(() => expect(last('wake_result')).toEqual({ type: 'wake_result', deviceId: 'pc-2', ok: true }));
    expect(wakes).toEqual([['pc', { op: 'wake', targetDeviceId: 'pc-2' }]]);

    const stop = { type: 'stop_session', deviceId: 'pc', sessionId: 'sess-ask', clientId: 'stop-1' } as const;
    await act(async () => {
      bus.sendCommandFromWatch(stop);
      bus.sendCommandFromWatch(stop);
    });
    await vi.waitFor(() => expect(last('session_message_result')).toMatchObject({ clientId: 'stop-1', ok: true }));
    expect(h.invoke.mock.calls.filter(([, channel]) => channel === 'maker:input:stop').map(([, , args]) => args))
      .toEqual([['sess-ask', { keepQueue: true, pauseQueue: true }]]);

    const open = { type: 'open_on_phone', deviceId: 'pc', sessionId: 'sess-ask' } as const;
    h.appState = 'background';
    await act(async () => { bus.sendCommandFromWatch(open); });
    expect(last('open_on_phone_result')?.ok).toBe(false);
    expect(h.routerPush).not.toHaveBeenCalled();
    h.appState = 'active';
    await act(async () => { bus.sendCommandFromWatch({ ...open, deviceId: 'pc-2' }); });
    expect(last('open_on_phone_result')?.ok).toBe(false);
    expect(h.routerPush).not.toHaveBeenCalled();
    await act(async () => { bus.sendCommandFromWatch(open); });
    expect(last('open_on_phone_result')?.ok).toBe(true);
    expect(h.routerPush).toHaveBeenCalledWith({
      pathname: '/sessions/[sessionId]', params: { sessionId: 'sess-ask', deviceId: 'pc' },
    });
    h.devices = devices;
  });

  it('skips rebuilding the watch transcript when a store emit changes only the level', async () => {
    const bus = new MockWatchConnectivityBus({ paired: true, watchAppInstalled: true, reachable: true });
    const events: PhoneToWatchEvent[] = [];
    bus.onWatchEvent((event) => { events.push(event); });
    render(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge nativeModule={bus.phoneNativeModule} />
      </>,
    );
    await act(async () => { await Promise.resolve(); });
    const watch = new SimulatedAppleWatchVoiceClient(bus);
    await act(async () => {
      watch.startCall({ audioMode: 'watch_audio' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(watch.getState().phase).toBe('listening'));
    const callId = lastStartedCallId();
    expect(callId).toBeTruthy();
    const transcriptEvents = () =>
      events.filter((event): event is Extract<PhoneToWatchEvent, { type: 'transcript' }> => event.type === 'transcript');

    await emitDesktopPush('pc', {
      callId,
      event: {
        type: 'call-record',
        record: {
          callId,
          startedAt: 1_000,
          turns: [
            { id: 'turn-user-1', role: 'user', text: 'Hello from the watch', at: 1_000 },
            { id: 'turn-assistant-1', role: 'assistant', text: 'Hi, how can I help?', at: 2_000 },
          ],
          handoffs: [],
        },
      },
    });
    await vi.waitFor(() =>
      expect(transcriptEvents().at(-1)).toMatchObject({
        callId,
        liveDraft: '',
        items: [
          { id: 'turn-assistant-1', kind: 'assistant', text: 'Hi, how can I help?' },
          { id: 'turn-user-1', kind: 'user', text: 'Hello from the watch' },
        ],
      }),
    );
    const transcriptCountAfterPush = transcriptEvents().length;

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    stringifySpy.mockClear();
    const { target, snapshot } = mobileVoiceCallStore.getState();
    const nextLevel = snapshot.level + 0.5;
    await act(async () => {
      mobileVoiceCallStore.setTargetAndSnapshot(target, { ...snapshot, level: nextLevel });
      await Promise.resolve();
    });
    const transcriptSigStringifies = stringifySpy.mock.calls.filter(
      ([value]) =>
        Boolean(value) && typeof value === 'object' && 'liveDraft' in (value as object) && 'items' in (value as object),
    ).length;
    stringifySpy.mockRestore();
    expect(transcriptSigStringifies).toBe(0);
    expect(transcriptEvents().length).toBe(transcriptCountAfterPush);
    expect(events.filter((event) => event.type === 'call_state').at(-1)).toMatchObject({
      call: { callId, level: nextLevel },
    });
    watch.dispose();
  });

  it('preserves multiple handoffs per turn in buildWatchTranscriptItems and merges updates for the same handoff id', () => {
    const baseSnapshot: MobileVoiceCallSnapshot = {
      phase: 'listening',
      callId: 'call-watch-multi',
      mode: 'realtime',
      muted: false,
      level: 0,
      transcript: '',
      modelName: 'Cindy Realtime',
      voice: 'marin',
      reconnecting: null,
      speakerFiltered: false,
      exitCountdown: null,
      error: null,
      callRecord: {
        callId: 'call-watch-multi',
        startedAt: 1_000,
        turns: [
          { id: 'u1', role: 'user', text: '帮我看一下构建状态', at: 1_100 },
          {
            id: 'u2',
            role: 'user',
            text: '查一下明天的天气，再给小王发消息说会议改到三点',
            at: 2_100,
          },
        ],
        handoffs: [
          { id: 'voice-task:call-watch-multi:u1', inputId: 'u1', text: '帮我看一下构建状态', state: 'sending' },
          { id: 'voice-task:call-watch-multi:u1', inputId: 'u1', text: '帮我看一下构建状态', state: 'accepted' },
          { id: 'voice-task:call-watch-multi:u2', inputId: 'u2', text: '查一下明天的天气', state: 'failed' },
          { id: 'voice-task:call-watch-multi:2:u2', inputId: 'u2', text: '给小王发消息说会议改到三点', state: 'sending' },
          { id: 'voice-task:call-watch-multi:2:u2', inputId: 'u2', text: '给小王发消息说会议改到三点', state: 'accepted' },
          { id: 'voice-task:call-watch-multi:orphan', inputId: 'missing', text: '补发任务一', state: 'completed' },
          { id: 'voice-task:call-watch-multi:2:orphan', inputId: 'missing', text: '补发任务二', state: 'failed' },
        ],
      },
    };

    const { items } = buildWatchTranscriptItems(baseSnapshot, true);
    expect(
      items.map((item) => ({
        id: item.id,
        kind: item.kind,
        text: item.text,
        handoffState: item.handoffState,
      })),
    ).toEqual([
      { id: 'voice-task:call-watch-multi:2:orphan', kind: 'task', text: '补发任务二', handoffState: 'failed' },
      { id: 'voice-task:call-watch-multi:orphan', kind: 'task', text: '补发任务一', handoffState: 'completed' },
      {
        id: 'voice-task:call-watch-multi:2:u2',
        kind: 'task',
        text: '给小王发消息说会议改到三点',
        handoffState: 'accepted',
      },
      { id: 'voice-task:call-watch-multi:u2', kind: 'task', text: '查一下明天的天气', handoffState: 'failed' },
      {
        id: 'u2',
        kind: 'user',
        text: '查一下明天的天气，再给小王发消息说会议改到三点',
        handoffState: undefined,
      },
      { id: 'u1', kind: 'user', text: '帮我看一下构建状态', handoffState: 'accepted' },
    ]);
  });
});
