// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DL_VOICE_CALL_CHANNEL, type RemoteVoiceCallPushPayload } from '@cindy/device-link';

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
  endWork: vi.fn(),
  createSpeakerGate: vi.fn(async () => undefined),
  startPhoneAudio: vi.fn(),
  actors: [] as Array<{
    id: string;
    externalId: string;
    kind: 'bot';
    name: string;
    homeDeviceId: string;
    avatar: string | null;
  }>,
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

vi.mock('react-native', () => ({
  Platform: { OS: 'ios', select: (map: Record<string, unknown>) => map.ios ?? map.default },
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ children }: { children?: unknown }) => children ?? null,
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
  Keyboard: { addListener: () => ({ remove: () => undefined }) },
  PanResponder: { create: () => ({ panHandlers: {} }) },
  Animated: {
    Value: class { constructor(public value: number) {} setValue(v: number) { this.value = v; } },
    ValueXY: class { setValue() {} getTranslateTransform() { return []; } },
    View: ({ children }: { children?: unknown }) => children ?? null,
    spring: () => ({ start: () => undefined }),
  },
  Image: { resolveAssetSource: () => null },
  AppState: {
    get currentState() { return h.appState; },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      h.appStateListeners.add(listener);
      return { remove: () => h.appStateListeners.delete(listener) };
    },
  },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock('@/watch-voice/native', () => ({ native: null }));
vi.mock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: {} }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'watch-uuid' }));
vi.mock('expo-audio', () => ({
  getRecordingPermissionsAsync: vi.fn(async () => ({ granted: true })),
  requestRecordingPermissionsAsync: vi.fn(async () => ({ granted: true })),
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: h.routerPush }) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'zh-CN' }, t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async () => h.saved,
    setItem: async (_key: string, value: string) => { h.saved = value; },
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
    getPresenceAvailability: (deviceId: string) =>
      h.devices.find((device) => device.deviceId === deviceId)?.online ?? true,
    readDeviceList: async () => ({ devices: h.devices }),
    holdBackgroundConnection: () => vi.fn(),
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
import type { PhoneToWatchEvent } from '@/watch-voice/protocol';
import { MockWatchConnectivityBus } from '@/watch-voice/simulator';
import { watchVoiceAudioBridge } from '@/watch-voice/watchAudioHandle';
import { WatchVoiceBridge } from '@/watch-voice/WatchVoiceBridge';

describe('WatchVoiceBridge explicit companion validation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    mobileVoiceCallStore.reset();
    watchVoiceAudioBridge.resetForTests();
    remoteSessionStore.clear();
    h.current = true;
    h.saved = null;
    h.actors = [
      { id: 'cindy', externalId: 'cindy-default', kind: 'bot', name: 'Cindy', homeDeviceId: 'pc', avatar: null },
      { id: 'dash', externalId: 'bot-dash', kind: 'bot', name: 'Dash', homeDeviceId: 'pc-2', avatar: null },
    ];
  });

  afterEach(() => {
    cleanup();
    mobileVoiceCallStore.reset();
    watchVoiceAudioBridge.resetForTests();
    vi.useRealTimers();
  });

  it('rejects start_call for a deleted companion with invalid_companion instead of silently dialing another bot', async () => {
    const bus = new MockWatchConnectivityBus();
    const events: PhoneToWatchEvent[] = [];
    bus.onWatchEvent((event) => events.push(event));

    h.invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'local-db:bots:get') {
        return { id: args?.[0], status: 'active', canonicalSessionId: `sess-${args?.[0]}` };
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
        return { models: [], selection: null, resolvedDefault: null };
      }
      return {};
    });

    render(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge nativeModule={bus.phoneNativeModule} />
      </>,
    );
    await act(async () => {});

    await act(async () => {
      bus.sendCommandFromWatch({ type: 'select_companion', companionId: 'dash' });
    });

    h.actors = [
      { id: 'nova', externalId: 'bot-nova', kind: 'bot', name: 'Nova', homeDeviceId: 'pc', avatar: null },
    ];
    const loadActors = vi.spyOn(api.client, 'actors');
    events.length = 0;

    await act(async () => {
      bus.sendCommandFromWatch({
        type: 'start_call',
        companionId: 'dash',
        audioMode: 'watch_audio',
        preferredCodec: 'ima_adpcm',
        wristState: 'raised',
        startRequestId: 'req-deleted',
      });
    });

    const dialedTarget = mobileVoiceCallStore.getState().target;
    const botGetIds = h.invoke.mock.calls
      .filter(([, ch]) => ch === 'local-db:bots:get')
      .map(([, , args]) => args?.[0]);
    const errorCallStates = events.filter(
      (e): e is Extract<PhoneToWatchEvent, { type: 'call_state' }> =>
        e.type === 'call_state' && e.call.phase === 'error',
    );
    expect({ dialedBotId: dialedTarget?.botId ?? null, botGetIds }).toEqual({
      dialedBotId: null,
      botGetIds: [],
    });
    expect(errorCallStates).toContainEqual(
      expect.objectContaining({
        type: 'call_state',
        call: expect.objectContaining({
          phase: 'error',
          error: 'invalid_companion',
          companionId: 'dash',
          companionName: 'Dash',
          startRequestId: 'req-deleted',
        }),
      }),
    );
    const snapshots = events.filter((e) => e.type === 'snapshot');
    expect(snapshots.at(-1)).toMatchObject({
      reason: 'ready',
      selectedCompanionId: 'nova',
      companions: [expect.objectContaining({ id: 'nova' })],
    });
    expect(loadActors).toHaveBeenCalledTimes(2);
  });

  it('dials a valid companion even when the roster never loaded', async () => {
    const bus = new MockWatchConnectivityBus();
    vi.spyOn(api.client, 'actors').mockRejectedValueOnce(new Error('network'));
    h.invoke.mockImplementation(async (_deviceId, channel, args) =>
      channel === 'local-db:bots:get'
        ? { id: args?.[0], status: 'active', canonicalSessionId: `sess-${args?.[0]}` }
        : { models: [], selection: null, resolvedDefault: null });

    render(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge nativeModule={bus.phoneNativeModule} />
      </>,
    );
    await act(async () => {});
    await act(async () => {
      bus.sendCommandFromWatch({
        type: 'start_call',
        companionId: 'dash',
        audioMode: 'watch_audio',
        preferredCodec: 'ima_adpcm',
        wristState: 'raised',
        startRequestId: 'req-early',
      });
    });

    expect(mobileVoiceCallStore.getState().target?.botId).toBe('bot-dash');
  });

  it('still selects the default companion when start_call omits companionId', async () => {
    const bus = new MockWatchConnectivityBus();
    h.invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'local-db:bots:get') {
        return { id: args?.[0], status: 'active', canonicalSessionId: `sess-${args?.[0]}` };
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
        return { models: [], selection: null, resolvedDefault: null };
      }
      return {};
    });

    render(
      <>
        <MobileVoiceCallHost />
        <WatchVoiceBridge nativeModule={bus.phoneNativeModule} />
      </>,
    );
    await act(async () => {});

    await act(async () => {
      bus.sendCommandFromWatch({
        type: 'start_call',
        audioMode: 'watch_audio',
        preferredCodec: 'ima_adpcm',
        wristState: 'raised',
        startRequestId: 'req-default',
      });
    });

    expect(mobileVoiceCallStore.getState().target?.botId).toBe('cindy-default');
  });

  it('rejects get_voice_settings and set_voice_settings for a deleted companion instead of falling back to another bot', async () => {
    const bus = new MockWatchConnectivityBus();
    const settingsEvents: Array<Extract<PhoneToWatchEvent, { type: 'voice_settings' }>> = [];
    bus.onWatchEvent((event) => {
      if (event.type === 'voice_settings') settingsEvents.push(event);
    });

    h.invoke.mockImplementation(async (_deviceId, channel) => {
      if (channel === DL_VOICE_CALL_CHANNEL) {
        return { models: [], selection: null, resolvedDefault: null };
      }
      return {};
    });

    render(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
    await act(async () => {});

    h.actors = [
      { id: 'cindy', externalId: 'cindy-default', kind: 'bot', name: 'Cindy', homeDeviceId: 'pc', avatar: null },
    ];
    await act(async () => {
      bus.sendCommandFromWatch({ type: 'sync_roster' });
    });

    await act(async () => {
      bus.sendCommandFromWatch({ type: 'get_voice_settings', companionId: 'dash' });
    });
    await act(async () => {
      bus.sendCommandFromWatch({
        type: 'set_voice_settings',
        companionId: 'dash',
        selection: {
          providerId: 'openai',
          modelId: 'gpt-realtime',
          voice: 'alloy',
          protocol: 'openai-realtime',
        },
      });
    });

    const settingsCalls = h.invoke.mock.calls
      .filter(([, ch]) => ch === DL_VOICE_CALL_CHANNEL)
      .map(([, , args]) => args?.[0]);
    expect(settingsCalls).toEqual([]);
    expect(settingsEvents).toHaveLength(2);
    expect(settingsEvents[0]?.settings).toMatchObject({ companionId: 'dash', error: 'failed' });
    expect(settingsEvents[1]?.settings).toMatchObject({ companionId: 'dash', error: 'failed' });

    await act(async () => {
      bus.sendCommandFromWatch({ type: 'get_voice_settings' });
    });
    const afterDefaultCalls = h.invoke.mock.calls
      .filter(([, ch]) => ch === DL_VOICE_CALL_CHANNEL)
      .map(([, , args]) => args?.[0]);
    expect(afterDefaultCalls).toEqual([{ op: 'get-settings', botId: 'cindy-default' }]);
  });
});
