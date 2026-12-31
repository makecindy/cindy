// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteVoiceCallPushPayload } from '@cindy/device-link';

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
  actors: [
    { id: 'cindy', externalId: 'cindy-default', kind: 'bot' as const, name: 'Cindy', homeDeviceId: 'pc', avatar: null },
  ],
  devices: [
    { deviceId: 'pc', name: 'Studio Mac', online: true, remoteControlEnabled: true },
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
vi.mock('expo-crypto', () => ({ randomUUID: () => 'watch-138-uuid' }));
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

import { remoteSessionStore } from '@/session/remoteSessionStore';
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import type { PhoneToWatchEvent } from '@/watch-voice/protocol';
import { MockWatchConnectivityBus } from '@/watch-voice/simulator';
import { watchVoiceAudioBridge } from '@/watch-voice/watchAudioHandle';
import { WatchVoiceBridge } from '@/watch-voice/WatchVoiceBridge';

describe('WatchVoiceBridge reply ack replay (#138)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mobileVoiceCallStore.reset();
    watchVoiceAudioBridge.resetForTests();
    remoteSessionStore.clear();
    h.current = true;
    h.saved = null;
  });

  afterEach(() => {
    cleanup();
    mobileVoiceCallStore.reset();
    watchVoiceAudioBridge.resetForTests();
    vi.useRealTimers();
  });

  it('replays session_message_result when Watch retries a delivered reply after ack loss without duplicate enqueue', async () => {
    const bus = new MockWatchConnectivityBus();
    const replyResults: Array<Extract<PhoneToWatchEvent, { type: 'session_message_result' }>> = [];
    bus.onWatchEvent((event) => {
      if (event.type === 'session_message_result') replyResults.push(event);
    });

    const enqueueGate = Promise.withResolvers<void>();
    const enqueuedClientIds: string[] = [];
    h.invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'local-db:sessions:get') {
        return {
          id: args?.[0],
          agentKind: 'cc',
          workingDir: '/repo',
          model: 'claude-sonnet',
          status: 'active',
        };
      }
      if (channel === 'maker:input:enqueue') {
        enqueuedClientIds.push(args?.[1]?.clientId);
        await enqueueGate.promise;
        return { accepted: true };
      }
      return {};
    });

    render(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
    await act(async () => {});

    const replyCmd = {
      type: 'send_session_message' as const,
      deviceId: 'pc',
      sessionId: 'sess-138',
      text: 'Proceed with deploy',
      clientId: 'wmsg-138-dup',
    };

    await act(async () => {
      bus.sendCommandFromWatch(replyCmd);
      bus.sendCommandFromWatch(replyCmd);
    });
    expect(enqueuedClientIds).toEqual(['wmsg-138-dup']);

    await act(async () => {
      bus.setLinkState({ reachable: false });
      enqueueGate.resolve();
    });
    expect(replyResults).toEqual([]);

    await act(async () => {
      bus.setLinkState({ reachable: true });
      bus.sendCommandFromWatch(replyCmd);
    });

    expect(enqueuedClientIds).toEqual(['wmsg-138-dup']);
    expect(replyResults).toEqual([
      {
        type: 'session_message_result',
        clientId: 'wmsg-138-dup',
        sessionId: 'sess-138',
        ok: true,
      },
    ]);
  });

  it('replays session_message_result for stop_session retries after ack loss and allows retrying after a real failure', async () => {
    const bus = new MockWatchConnectivityBus();
    const replyResults: Array<Extract<PhoneToWatchEvent, { type: 'session_message_result' }>> = [];
    bus.onWatchEvent((event) => {
      if (event.type === 'session_message_result') replyResults.push(event);
    });

    const stopGate = Promise.withResolvers<void>();
    let stopCalls = 0;
    let failFirst = true;
    h.invoke.mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:input:stop') {
        stopCalls += 1;
        if (failFirst) {
          failFirst = false;
          throw new Error('host_timeout');
        }
        await stopGate.promise;
        return { ok: true };
      }
      return {};
    });

    render(<WatchVoiceBridge nativeModule={bus.phoneNativeModule} />);
    await act(async () => {});

    const stopCmd = {
      type: 'stop_session' as const,
      deviceId: 'pc',
      sessionId: 'sess-stop',
      clientId: 'stop-138',
    };

    await act(async () => {
      bus.sendCommandFromWatch(stopCmd);
    });
    expect(stopCalls).toBe(1);
    expect(replyResults).toEqual([
      {
        type: 'session_message_result',
        clientId: 'stop-138',
        sessionId: 'sess-stop',
        ok: false,
        error: 'host_timeout',
      },
    ]);

    replyResults.length = 0;
    await act(async () => {
      bus.sendCommandFromWatch(stopCmd);
    });
    expect(stopCalls).toBe(2);

    await act(async () => {
      bus.setLinkState({ reachable: false });
      stopGate.resolve();
    });
    expect(replyResults).toEqual([]);

    await act(async () => {
      bus.setLinkState({ reachable: true });
      bus.sendCommandFromWatch(stopCmd);
    });
    expect(stopCalls).toBe(2);
    expect(replyResults).toEqual([
      {
        type: 'session_message_result',
        clientId: 'stop-138',
        sessionId: 'sess-stop',
        ok: true,
      },
    ]);
  });
});
