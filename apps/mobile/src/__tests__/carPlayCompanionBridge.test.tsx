// @vitest-environment jsdom
/**
 * Test value:
 * - Entry point & observable behavior: mounted `CarPlayCompanionBridge` + `MobileVoiceCallHost`
 *   + `MobileVoiceCallController` + `mobileVoiceCallStore` driving CarPlay voice calls over the
 *   shared `device-link:voice:call` / `device-link:voice:call:event` protocol, plus
 *   `useCarPlayLaunchGate` and `selectCarPlayCompanion`.
 * - Bug / rule basis: docs/product-rules/companion-voice-mode.md (CarPlay & mobile realtime voice
 *   call) and docs/dev-rules/credentials-and-local-storage.md (locked CarPlay cold start).
 * - Coverage gap: mobileVoiceCallController.test.ts tests the controller standalone without
 *   CarPlay scene lifecycle, `local-db:bots:get` canonical resolution, locked-phone `AppState`
 *   background retention, or CarPlay error/state projection.
 * - Minimal failing inputs: phone `AppState` moving to `background` during a CarPlay call vs a
 *   phone call, duplicate start taps, companion switch, disconnect mid-start, account switch
 *   before late downlink audio, older host `CHANNEL_NOT_ALLOWED`, and missing realtime model.
 * - Tier: unit (jsdom because it mounts the real React host + bridge hooks).
 */
import { useContext } from 'react';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DL_VOICE_CALL_CHANNEL,
  type RemoteVoiceCallPushPayload,
} from '@cindy/device-link';

const h = vi.hoisted(() => ({
  prepared: true,
  readable: true,
  current: true,
  micGranted: true,
  audioSupported: true,
  initialWindowMetrics: null as { frame: { x: number; y: number; width: number; height: number }; insets: { top: number; right: number; bottom: number; left: number } } | null,
  wrapperProvider: null as null | (() => any),
  setWrapperComponentProvider: vi.fn((provider: () => any) => {
    h.wrapperProvider = provider;
  }),
  saved: null as string | null,
  scope: '',
  appState: 'active' as string,
  appStateListeners: new Set<(state: string) => void>(),
  events: new Map<string, (event: any) => void>(),
  pushListeners: new Set<(deviceId: string, payload: RemoteVoiceCallPushPayload) => void>(),
  disconnectListeners: new Set<(deviceId: string) => void>(),
  auth: { isAuthenticated: true, user: { id: 'owner' }, accountGeneration: 1 },
  audioHandle: {
    enqueuePlayback: vi.fn(async () => true),
    stopPlayback: vi.fn(async () => ({ itemId: 'item-1', playedMs: 240 })),
    setCaptureMuted: vi.fn(async () => undefined),
    setAllowBackground: vi.fn(async () => undefined),
    playCue: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
  },
  audioCallbacks: null as null | {
    onChunk: (chunk: { pcm16: ArrayBuffer; trace: any }) => void;
    onError: (error: Error) => void;
    onPlaybackLevel: (event: { itemId: string; level: number; playedMs: number }) => void;
    onPlaybackFinished: (event: { itemId: string; playedMs: number }) => void;
  },
  startVoiceCallAudio: vi.fn(),
  invoke: vi.fn(),
  holdReleases: [] as ReturnType<typeof vi.fn>[],
  endWork: vi.fn(),
  avatarCacheFiles: new Map<string, string>(),
  cachedTeammateAvatars: new Map<string, any>(),
  cachedTeammateHydrated: false,
  lookupAvatar: vi.fn(),
  storeAvatar: vi.fn(),
  resolveAssetSource: vi.fn((asset: unknown) => {
    const raw = typeof asset === 'string' ? asset : String(asset ?? '');
    if (raw.includes('cindy.png')) return { uri: 'file:///App.app/assets/bot-presets/cindy.png' };
    if (raw.includes('dash.png')) return { uri: 'file:///App.app/assets/bot-presets/dash.png' };
    if (raw.includes('lizi.png')) return { uri: 'file:///App.app/assets/bot-presets/lizi.png' };
    return null;
  }),
  devices: [
    { deviceId: 'pc', name: 'Dash’s Mac Studio', online: true, remoteControlEnabled: true },
    { deviceId: 'pc-2', name: 'Home Mac mini', online: false, remoteControlEnabled: true },
  ] as Array<{ deviceId: string; name: string; selfName?: string | null; online: boolean; remoteControlEnabled: boolean }>,
  presenceByDevice: new Map<string, boolean | null>([
    ['pc', true],
    ['pc-2', false],
  ]),
  presenceVersion: 0,
  lastPresenceSnapshot: null as null | {
    deviceId: string;
    online: boolean;
    deviceName: string;
    selfName?: string | null;
    remoteControlEnabled: boolean;
  },
  actors: [
    {
      id: 'cindy',
      externalId: 'cindy-default',
      kind: 'bot',
      name: 'Cindy',
      homeDeviceId: 'pc' as string | null,
      avatar: null as string | null,
    },
    {
      id: 'another',
      externalId: 'bot-2',
      kind: 'bot',
      name: 'Other',
      homeDeviceId: 'pc-2',
      avatar: null as string | null,
    },
  ],
}));

const api = vi.hoisted(() => ({
  enabled: true,
  owner: 'owner:1:global',
  userId: 'owner',
  realm: 'global',
  current: () => h.current,
  client: { actors: async () => h.actors, cindyCompanionIds: async () => ['cindy-default'] },
}));
const defaultActors = [...h.actors];

const native = vi.hoisted(() => ({
  enabled: true,
  prepareConnectionCredentials: vi.fn(async () => h.prepared),
  bootStatus: vi.fn(async () => {}),
  attach: vi.fn(async (scope: string) => {
    h.scope = scope;
  }),
  detach: vi.fn(async () => {}),
  markReady: vi.fn(async () => {}),
  getConnection: vi.fn(async () => ({ connected: true, active: true })),
  microphoneGranted: vi.fn(async () => h.micGranted),
  configure: vi.fn(
    async (
      _scope: string,
      _rows: Array<Record<string, string>>,
      _selected: string,
      _reason: string,
    ) => {},
  ),
  update: vi.fn(async () => {}),
  setMuted: vi.fn(async (_scope: string, _muted: boolean) => {}),
  setTranscript: vi.fn(async (_scope: string, _payload: { liveDraft: string; items: Array<Record<string, unknown>> }) => {}),
  addListener: (event: string, callback: (value: any) => void) => {
    h.events.set(event, callback);
    return { remove: () => h.events.delete(event) };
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
    StyleSheet: { create: (styles: any) => styles },
    View: ({ children }: any) => children ?? null,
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
      View: ({ children }: any) => children ?? null,
      spring: () => ({ start: () => undefined }),
    },
    Image: {
      resolveAssetSource: (asset: unknown) => h.resolveAssetSource(asset),
    },
    AppRegistry: {
      setWrapperComponentProvider: (provider: () => any) => h.setWrapperComponentProvider(provider),
    },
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
const safeAreaContexts = vi.hoisted(() => ({
  insets: null as any,
  frame: null as any,
}));
vi.mock('react-native-safe-area-context', () => {
  const React = require('react') as typeof import('react');
  safeAreaContexts.insets = React.createContext<{ top: number; right: number; bottom: number; left: number } | null>(null);
  safeAreaContexts.frame = React.createContext<{ x: number; y: number; width: number; height: number } | null>(null);
  return {
    get initialWindowMetrics() {
      return h.initialWindowMetrics;
    },
    SafeAreaInsetsContext: safeAreaContexts.insets,
    SafeAreaFrameContext: safeAreaContexts.frame,
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  };
});
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'zh-CN' }, t: (key: string) => key }),
}));
vi.mock('@/carplay/native', () => ({ native }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'unique-car-scope' }));
vi.mock('expo-audio', () => ({
  getRecordingPermissionsAsync: vi.fn(async () => ({ granted: h.micGranted })),
  requestRecordingPermissionsAsync: vi.fn(async () => ({ granted: h.micGranted })),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async () => h.saved,
    setItem: async (_key: string, value: string) => {
      h.saved = value;
    },
  },
}));
vi.mock('@/chat/useChatServer', () => ({ useChatClient: () => api }));
vi.mock('@/device-link/peerFileCache', () => ({
  createPeerFileCache: vi.fn(async () => ({
    lookupAvatar: (identity: string) => h.lookupAvatar(identity),
    storeAvatar: (identity: string, url: string, mimeType: string, isCurrent?: () => boolean) =>
      h.storeAvatar(identity, url, mimeType, isCurrent),
  })),
}));
vi.mock('@/device-link/remoteResourceCache', () => ({
  readRemoteResourceSnapshot: vi.fn(async () => {
    h.cachedTeammateHydrated = true;
    return { home: [], items: {}, read: {} };
  }),
  cachedBotItem: (_userId: string, _collectionId: string, deviceId: string, botId: string) => {
    if (!h.cachedTeammateHydrated) return null;
    const avatar = h.cachedTeammateAvatars.get(`${deviceId}:${botId}`);
    return avatar ? { display: { avatar } } : null;
  },
}));
vi.mock('@/auth/deviceId', () => ({ isCredentialStoreReadable: async () => h.readable }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    invoke: h.invoke,
    presenceVersion: h.presenceVersion,
    lastPresenceSnapshot: h.lastPresenceSnapshot,
    getPresenceAvailability: (deviceId: string) =>
      h.presenceByDevice.has(deviceId) ? (h.presenceByDevice.get(deviceId) ?? null) : true,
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
  isMobileVoiceCallAudioSupported: () => h.audioSupported,
  startMobileVoiceCallAudio: h.startVoiceCallAudio,
}));
vi.mock('@/session/mobileSpeakerFilter', () => ({
  createMobileSpeakerGate: vi.fn(async () => undefined),
}));
vi.mock('@/notifications/backgroundWork', () => ({
  beginBackgroundWork: async () => ({ budgetMs: 6000, end: h.endWork }),
}));
vi.mock('@/voice-call/MobileVoiceCallBar', () => ({
  MobileVoiceCallBar: () => null,
  MobileVoiceCallPill: () => null,
}));
vi.mock('@/voice-call/MobileVoiceCallTranscriptSheet', () => ({
  MobileVoiceCallTranscriptSheet: () => null,
}));
vi.mock('@/voice-call/MobileVoiceSettingsSheet', () => ({
  MobileVoiceSettingsSheet: () => null,
}));

import { useCarPlayLaunchGate } from '../carplay/useCarPlayLaunchGate';
import { installCarPlayHeadlessSafeAreaWrapper } from '../carplay/headlessSafeArea';
import { CarPlayCompanionBridge } from '../carplay/CarPlayCompanionBridge';
import { selectCarPlayCompanion } from '../carplay/companion';
import { MobileVoiceCallHost } from '../voice-call/MobileVoiceCallHost';
import { mobileVoiceCallStore } from '../voice-call/mobileVoiceCallStore';

const emitCommand = async (action: string) => {
  await act(async () => {
    h.events.get('command')?.({ scope: h.scope, action });
    await Promise.resolve();
  });
};

const emitConnection = async (connected: boolean, active: boolean, scope?: string) => {
  await act(async () => {
    h.events.get('connection')?.({ connected, active, ...(scope === undefined ? {} : { scope }) });
    await Promise.resolve();
  });
};

const emitAppState = async (next: string) => {
  h.appState = next;
  await act(async () => {
    for (const listener of h.appStateListeners) listener(next);
    await Promise.resolve();
  });
};

const emitPush = async (deviceId: string, payload: RemoteVoiceCallPushPayload) => {
  await act(async () => {
    for (const listener of h.pushListeners) listener(deviceId, payload);
    await Promise.resolve();
  });
};

function lastStartedCallId(): string {
  const startCall = [...h.invoke.mock.calls]
    .reverse()
    .find(([, channel, args]) => channel === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start');
  return startCall?.[2]?.[0]?.callId ?? '';
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mobileVoiceCallStore.reset();
  h.prepared = true;
  h.readable = true;
  h.current = true;
  h.micGranted = true;
  h.audioSupported = true;
  h.initialWindowMetrics = null;
  h.wrapperProvider = null;
  native.enabled = true;
  h.saved = null;
  h.actors = [...defaultActors];
  h.avatarCacheFiles.clear();
  h.cachedTeammateAvatars.clear();
  h.cachedTeammateHydrated = false;
  h.lookupAvatar.mockImplementation(async (identity: string) => {
    const uri = h.avatarCacheFiles.get(identity);
    return uri ? { uri } : null;
  });
  h.storeAvatar.mockImplementation(async (identity: string, _url: string, _mimeType: string, isCurrent?: () => boolean) => {
    if (isCurrent && !isCurrent()) return false;
    h.avatarCacheFiles.set(identity, `file:///Caches/avatars/${encodeURIComponent(identity)}.png`);
    return true;
  });
  h.appState = 'active';
  h.appStateListeners.clear();
  h.events.clear();
  h.pushListeners.clear();
  h.disconnectListeners.clear();
  h.holdReleases = [];
  h.audioCallbacks = null;
  h.auth = { isAuthenticated: true, user: { id: 'owner' }, accountGeneration: 1 };
  api.client.actors = async () => h.actors;
  api.client.cindyCompanionIds = async () => ['cindy-default'];
  h.startVoiceCallAudio.mockImplementation(async (options) => {
    if (options.canStart && !options.canStart()) throw new Error('call_ended');
    h.audioCallbacks = {
      onChunk: options.onChunk,
      onError: options.onError,
      onPlaybackLevel: options.onPlaybackLevel,
      onPlaybackFinished: options.onPlaybackFinished,
    };
    return h.audioHandle;
  });
  h.invoke.mockImplementation(async (deviceId, channel, args, options) => {
    options?.preSend?.();
    if (channel === 'local-db:bots:get') {
      return {
        id: args?.[0],
        status: 'active',
        canonicalSessionId: deviceId === 'pc-2' ? 'sess-other' : 'sess-cindy',
      };
    }
    if (channel === DL_VOICE_CALL_CHANNEL) {
      const req = args?.[0];
      if (req?.op === 'start') {
        return {
          callId: req.callId,
          inputGeneration: 0,
          protocol: 'openai-realtime',
          modelName: 'Cindy Realtime',
          voice: 'alloy',
        };
      }
      return { ok: true };
    }
    return {};
  });
});

afterEach(() => {
  cleanup();
  mobileVoiceCallStore.reset();
  vi.useRealTimers();
});

async function mountBoth() {
  const view = render(
    <>
      <MobileVoiceCallHost />
      <CarPlayCompanionBridge />
    </>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return view;
}

describe('CarPlay root companion bridge on shared mobile voice call', () => {
  it('auto-connects directly to the previously saved buddy on CarPlay launch', async () => {
    h.saved = 'another';
    await mountBoth();
    await vi.waitFor(() => expect(native.update).toHaveBeenLastCalledWith(h.scope, 'listening'));

    const voiceStarts = h.invoke.mock.calls.filter(
      ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start',
    );
    expect(voiceStarts).toHaveLength(1);
    expect(voiceStarts[0]?.[0]).toBe('pc-2');
    expect(voiceStarts[0]?.[2]?.[0]).toMatchObject({
      op: 'start',
      botId: 'bot-2',
      sessionId: 'sess-other',
    });
  });

  it('preserves a phone call across lookup and CarPlay disconnect, projects its buddy, and lets CarPlay End Call hang up', async () => {
    await mountBoth();
    await emitCommand('cancel');
    h.invoke.mockClear();
    h.audioHandle.stop.mockClear();
    let finishLookup!: (actors: typeof h.actors) => void;
    api.client.actors = () => new Promise((resolve) => { finishLookup = resolve; });
    await emitCommand('start');
    await act(async () => {
      mobileVoiceCallStore.startCall({
        deviceId: 'pc-2', deviceName: 'Home Mac mini', botId: 'bot-2', botName: 'Other',
        sessionId: 'phone-session',
      });
      await Promise.resolve();
      finishLookup(h.actors);
      await Promise.resolve();
    });
    expect(mobileVoiceCallStore.getState().target?.sessionId).toBe('phone-session');
    expect(h.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:bots:get')).toHaveLength(1);
    // CarPlay displays the actual active phone-call buddy ('another') instead of saved 'cindy'.
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'another', 'ready');

    // Disconnecting CarPlay while unlocked keeps the phone-originated call alive on the phone.
    await emitConnection(false, false, h.scope);
    expect(mobileVoiceCallStore.getState().target?.sessionId).toBe('phone-session');
    expect(h.audioHandle.stop).not.toHaveBeenCalled();

    // Reconnecting CarPlay re-projects the active phone call; tapping End Call on CarPlay ends it.
    await emitConnection(true, true);
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'listening');
    await emitCommand('cancel');
    expect(mobileVoiceCallStore.getState().target).toBeNull();
    expect(h.audioHandle.stop).toHaveBeenCalledOnce();
    // Returning to idle restores the driver's saved buddy selection ('cindy').
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'ready');
  });

  it('keeps CarPlay calls alive across Maps/Home scene switches without redialing after manual hangup', async () => {
    await mountBoth();
    await vi.waitFor(() => expect(native.update).toHaveBeenLastCalledWith(h.scope, 'listening'));
    const startsAfterLaunch = h.invoke.mock.calls.filter(
      ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start',
    ).length;
    expect(startsAfterLaunch).toBe(1);

    // Driver switches to Apple Maps (connected=true, active=false): call stays live.
    await emitConnection(true, false);
    expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('listening');
    expect(h.audioHandle.stop).not.toHaveBeenCalled();

    // Assistant speaks while driver is in Maps: CarPlay state keeps syncing.
    await act(async () => {
      h.audioCallbacks?.onPlaybackLevel({ itemId: 'item-maps', level: 0.4, playedMs: 100 });
    });
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'speaking');

    // Driver returns to Cindy on CarPlay: active call stays intact without redialing.
    await emitConnection(true, true);
    expect(
      h.invoke.mock.calls.filter(
        ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start',
      ),
    ).toHaveLength(1);

    // Driver hangs up manually, switches to Maps, and returns: stays ready without auto-redialing.
    await emitCommand('cancel');
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'ready');
    await emitConnection(true, false);
    await emitConnection(true, true);
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'ready');
    expect(
      h.invoke.mock.calls.filter(
        ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start',
      ),
    ).toHaveLength(1);
  });

  it('releases a pending roster lookup immediately on disconnect', async () => {
    let finishActors!: (actors: typeof h.actors) => void;
    api.client.actors = () => new Promise((resolve) => { finishActors = resolve; });
    await mountBoth();
    expect(h.holdReleases).toHaveLength(1);
    await emitConnection(false, false);
    expect(h.holdReleases[0]).toHaveBeenCalledOnce();
    expect(h.endWork).toHaveBeenCalledOnce();
    finishActors(h.actors);
    await act(async () => { await Promise.resolve(); });
    expect(h.holdReleases[0]).toHaveBeenCalledOnce();
  });

  // Unit regression for #14088: Expo can deliver an older bridge's queued disconnect after attach.
  it('ignores previous-scope disconnect events and accepts the current scope', async () => {
    await mountBoth();
    await vi.waitFor(() => expect(native.update).toHaveBeenLastCalledWith(h.scope, 'listening'));

    await emitConnection(false, false, 'previous-fixture-scope');
    expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('listening');

    await emitConnection(false, false, h.scope);
    expect(mobileVoiceCallStore.getState().target).toBeNull();
  });

  // Unit regression for #14088: the cached roster used to suppress a fresh lookup after
  // CarPlay reconnected, then became inactive before that lookup completed.
  it('resumes an interrupted roster refresh when returning from Maps after reconnect', async () => {
    await mountBoth();
    await vi.waitFor(() => expect(native.update).toHaveBeenLastCalledWith(h.scope, 'listening'));
    const firstCallId = lastStartedCallId();
    await emitConnection(false, false);

    let finishActors!: (actors: typeof h.actors) => void;
    api.client.actors = vi.fn(async () => h.actors)
      .mockImplementationOnce(() => new Promise((resolve) => { finishActors = resolve; }));
    await emitConnection(true, true);
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'connecting');
    await emitConnection(true, false);
    finishActors([]);
    await act(async () => { await Promise.resolve(); });
    expect(lastStartedCallId()).toBe(firstCallId);

    await emitConnection(true, true);
    await vi.waitFor(() => expect(native.update).toHaveBeenLastCalledWith(h.scope, 'listening'));
    expect(lastStartedCallId()).not.toBe(firstCallId);
  });

  it('identifies a renamed bucket-only Cindy after a companion without a home computer', async () => {
    const cindy = { ...h.actors[0], externalId: 'renamed-cindy' };
    h.actors = [{ ...cindy, id: 'cloud-only', externalId: 'cloud-only', homeDeviceId: null }, cindy];
    api.client.cindyCompanionIds = async () => [];
    h.invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'local-db:bots:get') {
        return { status: 'active', templateId: 'cindy', canonicalSessionId: 'sess-cindy' };
      }
      if (channel === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start') {
        return {
          callId: args[0].callId,
          inputGeneration: 0,
          protocol: 'openai-realtime',
          modelName: 'Cindy Realtime',
          voice: 'alloy',
        };
      }
      return { ok: true };
    });
    await mountBoth();
    expect(native.configure).toHaveBeenLastCalledWith(
      h.scope, expect.any(Array), 'cindy', 'ready',
    );
    expect(h.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:bots:get').length).toBeGreaterThanOrEqual(1);
    await emitCommand('cancel');
    h.actors = [
      cindy,
      { ...cindy, id: 'other', externalId: 'another' },
    ];
    await emitCommand('refresh');
    expect(native.configure).toHaveBeenLastCalledWith(
      h.scope, expect.any(Array), 'cindy', 'ready',
    );
  });

  it('opens once via device-link:voice:call, streams audio, handles barge-in, and hangs up cleanly', async () => {
    await mountBoth();
    await emitCommand('start');
    await emitCommand('start');

    const botGets = h.invoke.mock.calls.filter(([, ch]) => ch === 'local-db:bots:get');
    const voiceStarts = h.invoke.mock.calls.filter(
      ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start',
    );
    expect(botGets).toHaveLength(1);
    expect(botGets[0]).toEqual([
      'pc',
      'local-db:bots:get',
      ['cindy-default'],
      expect.objectContaining({ background: true, noResultCache: true }),
    ]);
    expect(voiceStarts).toHaveLength(1);
    expect(voiceStarts[0]?.[0]).toBe('pc');
    expect(voiceStarts[0]?.[2]?.[0]).toMatchObject({
      op: 'start',
      botId: 'cindy-default',
      sessionId: 'sess-cindy',
    });
    expect(voiceStarts[0]?.[3]).toEqual(
      expect.objectContaining({ background: true, noResultCache: true }),
    );
    expect(h.startVoiceCallAudio).toHaveBeenCalledTimes(1);
    expect(h.startVoiceCallAudio.mock.calls[0]?.[0]).toMatchObject({ allowBackground: true });
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'listening');

    const callId = lastStartedCallId();
    await act(async () => {
      h.audioCallbacks?.onChunk({
        pcm16: new Uint8Array(3200).buffer,
        trace: { capturedAt: 1, convertedAt: 1, chunkIndex: 0, sampleRate: 16_000, durationMs: 100 },
      });
      await Promise.resolve();
    });
    const audioInvokes = h.invoke.mock.calls.filter(
      ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'audio',
    );
    expect(audioInvokes).toHaveLength(1);
    expect(audioInvokes[0]?.[3]).toEqual(
      expect.objectContaining({ background: true, noResultCache: true }),
    );

    await emitPush('pc', {
      callId,
      event: {
        type: 'realtime-audio-chunk',
        itemId: 'item-1',
        seq: 0,
        pcmBase64: 'AAAAAA==',
        sampleRate: 24_000,
        done: false,
      },
    });
    expect(h.audioHandle.enqueuePlayback).toHaveBeenCalledWith('item-1', 'AAAAAA==', 24_000, false);

    await act(async () => {
      h.audioCallbacks?.onPlaybackLevel({ itemId: 'item-1', level: 0.5, playedMs: 120 });
    });
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'speaking');

    await emitPush('pc', {
      callId,
      event: { type: 'realtime-interrupt', throughResponse: 1 },
    });
    expect(h.audioHandle.stopPlayback).toHaveBeenCalledOnce();
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'listening');

    await emitCommand('cancel');
    expect(h.audioHandle.stop).toHaveBeenCalledOnce();
    expect(
      h.invoke.mock.calls.some(
        ([device, ch, args]) =>
          device === 'pc' && ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'end' && args?.[0]?.callId === callId,
      ),
    ).toBe(true);
    expect(h.holdReleases.every((release) => release.mock.calls.length === 1)).toBe(true);
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'ready');
  });

  it('keeps calls alive across phone lock while CarPlay is connected, and pauses phone-origin calls when disconnected', async () => {
    await mountBoth();
    h.appState = 'background';
    await emitCommand('start');
    expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('listening');

    await emitAppState('background');
    expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('listening');
    expect(h.audioHandle.stop).not.toHaveBeenCalled();

    await emitCommand('cancel');
    expect(h.audioHandle.stop).toHaveBeenCalledTimes(1);

    // Disconnect CarPlay: phone-origin call has no background capture and pauses on screen lock.
    await emitConnection(false, false);
    h.appState = 'active';
    await act(async () => {
      mobileVoiceCallStore.startCall({
        deviceId: 'pc',
        deviceName: 'Mac',
        botId: 'cindy-default',
        botName: 'Cindy',
        sessionId: 'sess-cindy',
      });
      await Promise.resolve();
    });
    expect(h.startVoiceCallAudio.mock.calls[1]?.[0]?.allowBackground).toBeUndefined();
    expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('listening');

    await emitAppState('background');
    expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('paused');
    expect(h.audioHandle.stop).toHaveBeenCalledTimes(2);

    // Phone-origin call dynamically opts into background retention when CarPlay connects mid-call.
    h.appState = 'active';
    await act(async () => {
      mobileVoiceCallStore.startCall({
        deviceId: 'pc',
        deviceName: 'Mac',
        botId: 'cindy-default',
        botName: 'Cindy',
        sessionId: 'sess-cindy',
      });
      await Promise.resolve();
    });
    expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('listening');
    await emitConnection(true, false);
    expect(h.audioHandle.setAllowBackground).toHaveBeenLastCalledWith(true);

    await emitAppState('background');
    expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('listening');
    expect(h.audioHandle.stop).toHaveBeenCalledTimes(2);

    // Disconnecting CarPlay while phone is locked releases background retention and pauses cleanly.
    await emitConnection(false, false);
    expect(h.audioHandle.setAllowBackground).toHaveBeenLastCalledWith(false);
    expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('paused');
    expect(h.audioHandle.stop).toHaveBeenCalledTimes(3);
  });

  it('switches companions mid-call, waits for prior end, and automatically dials the new companion', async () => {
    let releaseFirstEnd!: () => void;
    let firstEndInvoked = false;
    h.invoke.mockImplementation((deviceId, channel, args, options) => {
      options?.preSend?.();
      if (channel === 'local-db:bots:get') {
        const botId = String(args?.[0] ?? '');
        return Promise.resolve({
          id: botId,
          status: 'active',
          canonicalSessionId: botId === 'cindy-default' ? 'sess-cindy' : 'sess-other',
        });
      }
      if (channel === DL_VOICE_CALL_CHANNEL) {
        const op = args?.[0]?.op;
        if (op === 'end' && !firstEndInvoked) {
          firstEndInvoked = true;
          return new Promise((resolve) => {
            releaseFirstEnd = () => resolve({ ok: true });
          });
        }
        if (op === 'start') {
          return Promise.resolve({
            callId: args[0].callId,
            inputGeneration: 0,
            protocol: 'openai-realtime',
            modelName: 'Cindy Realtime',
            voice: 'alloy',
          });
        }
      }
      return Promise.resolve({ ok: true });
    });

    await mountBoth();
    await vi.waitFor(() => expect(native.update).toHaveBeenLastCalledWith(h.scope, 'listening'));

    // Re-selecting the already-active buddy mid-call must NOT drop or restart the call.
    await emitCommand('select:cindy');
    expect(firstEndInvoked).toBe(false);

    // Selecting another buddy mid-call ends the first call and waits for `end` before dialing the second.
    await emitCommand('select:another');
    expect(h.saved).toBe('another');
    expect(firstEndInvoked).toBe(true);
    const startsBeforeEndSettled = h.invoke.mock.calls.filter(
      ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start',
    );
    expect(startsBeforeEndSettled).toHaveLength(1);

    await act(async () => {
      releaseFirstEnd();
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(native.update).toHaveBeenLastCalledWith(h.scope, 'listening'));

    const voiceOps = h.invoke.mock.calls
      .filter(([, ch]) => ch === DL_VOICE_CALL_CHANNEL)
      .map(([device, , args]) => [device, args?.[0]?.op, args?.[0]?.sessionId]);
    expect(voiceOps).toEqual([
      ['pc', 'start', 'sess-cindy'],
      ['pc', 'end', undefined],
      ['pc-2', 'start', 'sess-other'],
    ]);
  });

  it('releases a delayed start after CarPlay disconnect without opening the microphone', async () => {
    let resolveStart!: (value: unknown) => void;
    h.invoke.mockImplementation((deviceId, channel, args, options) => {
      options?.preSend?.();
      if (channel === 'local-db:bots:get') {
        return Promise.resolve({ id: args?.[0], status: 'active', canonicalSessionId: 'sess-cindy' });
      }
      if (channel === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start') {
        return new Promise((resolve) => {
          resolveStart = resolve;
        });
      }
      return Promise.resolve({ ok: true });
    });

    await mountBoth();
    const callId = lastStartedCallId();
    await emitConnection(false, false);
    await act(async () => {
      resolveStart({
        callId,
        inputGeneration: 0,
        protocol: 'openai-realtime',
        modelName: 'Cindy Realtime',
        voice: 'alloy',
      });
      await Promise.resolve();
    });

    expect(h.startVoiceCallAudio).not.toHaveBeenCalled();
    expect(
      h.invoke.mock.calls.some(
        ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'end' && args?.[0]?.callId === callId,
      ),
    ).toBe(true);
  });

  it('tears down on account switch and discards late downlink audio', async () => {
    const view = await mountBoth();
    await vi.waitFor(() => expect(native.update).toHaveBeenLastCalledWith(h.scope, 'listening'));
    const callId = lastStartedCallId();

    h.auth = { isAuthenticated: true, user: { id: 'other-owner' }, accountGeneration: 2 };
    view.rerender(
      <>
        <MobileVoiceCallHost />
        <CarPlayCompanionBridge />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    await emitPush('pc', {
      callId,
      event: {
        type: 'realtime-audio-chunk',
        itemId: 'stale-item',
        seq: 0,
        pcmBase64: 'AQACAA==',
        sampleRate: 24_000,
        done: true,
      },
    });

    expect(h.audioHandle.enqueuePlayback).not.toHaveBeenCalled();
    expect(h.audioHandle.stop).toHaveBeenCalledOnce();
  });

  it.each([
    ['CHANNEL_NOT_ALLOWED', 'upgradeHost'],
    ['VOICE_MODEL_UNAVAILABLE', 'configureVoice'],
    ['VOICE_CONVERSATION_BUSY', 'busy'],
    ['DEVICE_OFFLINE', 'offline'],
  ] as const)('maps host start rejection %s to CarPlay reason %s without opening microphone', async (errorCode, expectedReason) => {
    h.invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'local-db:bots:get') {
        return { id: args?.[0], status: 'active', canonicalSessionId: 'sess-cindy' };
      }
      if (channel === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start') {
        throw Object.assign(new Error(errorCode), { code: errorCode });
      }
      return { ok: true };
    });

    await mountBoth();
    await act(async () => {
      await Promise.resolve();
    });

    expect(h.startVoiceCallAudio).not.toHaveBeenCalled();
    expect(native.configure).toHaveBeenLastCalledWith(
      h.scope,
      expect.any(Array),
      'cindy',
      expectedReason,
    );
    expect(mobileVoiceCallStore.getState().target).toBeNull();
  });

  it('prompts for microphone access immediately on a locked phone without opening a call', async () => {
    h.appState = 'background';
    h.micGranted = false;
    await mountBoth();

    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.startVoiceCallAudio).not.toHaveBeenCalled();
    expect(native.configure).toHaveBeenLastCalledWith(
      h.scope,
      expect.any(Array),
      'cindy',
      'microphone',
    );
  });
});

// Same startup lifecycle: car activity is not proof of an unlocked Keychain.
it('waits for protected data without changing identity, then keeps the mounted runtime on lock', async () => {
  h.prepared = false;
  const view = renderHook(() => useCarPlayLaunchGate());
  await act(async () => {});
  expect(view.result.current).toBe(false);
  expect(native.bootStatus).toHaveBeenLastCalledWith('unlock');
  h.prepared = true;
  await act(async () => {
    h.events.get('protectedData')?.({});
  });
  expect(view.result.current).toBe(true);
  h.prepared = false;
  view.rerender();
  expect(view.result.current).toBe(true);
});

it('re-checks CarPlay launch gate when the phone app becomes active after unlock', async () => {
  h.prepared = false;
  const view = renderHook(() => useCarPlayLaunchGate());
  await act(async () => {});
  expect(view.result.current).toBe(false);
  h.prepared = true;
  await act(async () => {
    h.appStateListeners.forEach((listener) => listener('active'));
  });
  expect(view.result.current).toBe(true);
});

// Prepared attributes alone cannot prove first unlock since reboot; require a real read.
it('allows migrated locked cold startup, but holds startup when Keychain rejects reads', async () => {
  h.prepared = true;
  h.readable = false;
  const view = renderHook(() => useCarPlayLaunchGate());
  await act(async () => {});
  expect(view.result.current).toBe(false);
  h.readable = true;
  await act(async () => {
    h.events.get('protectedData')?.({});
  });
  expect(view.result.current).toBe(true);
  view.unmount();
  const cold = renderHook(() => useCarPlayLaunchGate());
  await act(async () => {});
  expect(cold.result.current).toBe(true);
  expect(native.bootStatus).toHaveBeenLastCalledWith('connecting');
});

describe('CarPlay companion identity', () => {
  const actors = [
    { id: 'lookalike', externalId: 'other', kind: 'bot', name: 'Cindy', avatar: null, homeDeviceId: 'pc-1' },
    {
      id: 'preset',
      externalId: 'cindy-default',
      kind: 'bot',
      name: 'Renamed',
      avatar: null,
      homeDeviceId: 'pc-2',
    },
  ];
  it('defaults to the actual Cindy identity and restores an explicit car-only choice', () => {
    expect(selectCarPlayCompanion(actors, null, ['cindy-default'])?.id).toBe('preset');
    expect(selectCarPlayCompanion(actors, 'lookalike', ['cindy-default'])?.id).toBe('lookalike');
    expect(selectCarPlayCompanion(actors, 'removed', [])).toBeNull();
  });
});

describe('CarPlay headless cold-start safe-area wrapper', () => {
  it('installs parent zero safe-area contexts only when CarPlay is enabled without initialWindowMetrics', () => {
    h.initialWindowMetrics = {
      frame: { x: 0, y: 0, width: 390, height: 844 },
      insets: { top: 59, right: 0, bottom: 34, left: 0 },
    };
    expect(installCarPlayHeadlessSafeAreaWrapper()).toBe(false);
    expect(h.setWrapperComponentProvider).not.toHaveBeenCalled();

    h.initialWindowMetrics = null;
    native.enabled = false;
    expect(installCarPlayHeadlessSafeAreaWrapper()).toBe(false);
    expect(h.setWrapperComponentProvider).not.toHaveBeenCalled();

    native.enabled = true;
    expect(installCarPlayHeadlessSafeAreaWrapper()).toBe(true);
    expect(h.setWrapperComponentProvider).toHaveBeenCalledOnce();
    const Wrapper = h.wrapperProvider!();
    let observedInsets: unknown = null;
    let observedFrame: unknown = null;
    function Probe() {
      observedInsets = useContext(safeAreaContexts.insets);
      observedFrame = useContext(safeAreaContexts.frame);
      return null;
    }
    render(<Wrapper><Probe /></Wrapper>);
    expect(observedInsets).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
    expect(observedFrame).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });
});

describe('CarPlay companion avatars', () => {
  it('publishes preset file URIs, emojis, and monograms with string-only row payloads', async () => {
    h.actors = [
      { id: 'cindy', externalId: 'cindy-default', kind: 'bot', name: 'Cindy', homeDeviceId: 'pc', avatar: null },
      { id: 'dash', externalId: 'bot-dash', kind: 'bot', name: 'Dash', homeDeviceId: 'pc', avatar: 'cindy://avatar/preset/dash' },
      { id: 'cat', externalId: 'bot-cat', kind: 'bot', name: 'Mimi', homeDeviceId: 'pc', avatar: '🐱' },
      { id: 'plain', externalId: 'bot-plain', kind: 'bot', name: 'Nova', homeDeviceId: 'pc', avatar: null },
    ];
    await mountBoth();

    const rows = native.configure.mock.calls.at(-1)?.[1] as Array<Record<string, unknown>>;
    expect(rows).toEqual([
      { id: 'cindy', name: 'Cindy', avatarText: 'C', avatarUri: 'file:///App.app/assets/bot-presets/cindy.png', hostName: 'Dash’s Mac Studio', hostOnline: '1' },
      { id: 'dash', name: 'Dash', avatarText: 'D', avatarUri: 'file:///App.app/assets/bot-presets/dash.png', hostName: 'Dash’s Mac Studio', hostOnline: '1' },
      { id: 'cat', name: 'Mimi', avatarText: 'M', avatarEmoji: '🐱', hostName: 'Dash’s Mac Studio', hostOnline: '1' },
      { id: 'plain', name: 'Nova', avatarText: 'N', hostName: 'Dash’s Mac Studio', hostOnline: '1' },
    ]);
    for (const row of rows) {
      for (const value of Object.values(row)) {
        expect(typeof value).toBe('string');
      }
    }
  });

  it('uses disk-cached HTTPS avatars immediately, downloads selected miss first, and drops late writes on disconnect', async () => {
    const cachedUrl = 'https://cdn.example.com/cindy-custom.png';
    const selectedUrl = 'https://cdn.example.com/other.png';
    const secondaryUrl = 'https://cdn.example.com/third.png';
    h.saved = 'another';
    h.avatarCacheFiles.set(JSON.stringify(['', cachedUrl]), 'file:///Caches/avatars/cached-cindy.png');
    h.actors = [
      { id: 'cindy', externalId: 'cindy-default', kind: 'bot', name: 'Cindy', homeDeviceId: 'pc', avatar: cachedUrl },
      { id: 'another', externalId: 'bot-2', kind: 'bot', name: 'Other', homeDeviceId: 'pc-2', avatar: selectedUrl },
      { id: 'third', externalId: 'bot-3', kind: 'bot', name: 'Third', homeDeviceId: 'pc-2', avatar: secondaryUrl },
    ];

    const downloadedOrder: string[] = [];
    let releaseSecondary!: (ok: boolean) => void;
    h.storeAvatar.mockImplementation(async (identity: string, url: string) => {
      downloadedOrder.push(url);
      if (url === secondaryUrl) {
        return new Promise<boolean>((resolve) => {
          releaseSecondary = resolve;
        });
      }
      h.avatarCacheFiles.set(identity, 'file:///Caches/avatars/downloaded-other.png');
      return true;
    });

    await mountBoth();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(downloadedOrder).toEqual([selectedUrl, secondaryUrl]);
    const rowsBeforeDisconnect = native.configure.mock.calls.at(-1)?.[1] as Array<Record<string, string>>;
    expect(rowsBeforeDisconnect.find((row) => row.id === 'cindy')?.avatarUri).toBe(
      'file:///Caches/avatars/cached-cindy.png',
    );
    expect(rowsBeforeDisconnect.find((row) => row.id === 'another')?.avatarUri).toBe(
      'file:///Caches/avatars/downloaded-other.png',
    );
    expect(rowsBeforeDisconnect.find((row) => row.id === 'third')?.avatarUri).toBeUndefined();

    const configureCountBeforeDisconnect = native.configure.mock.calls.length;
    await emitConnection(false, false);
    const configureCountAfterDisconnect = native.configure.mock.calls.length;
    expect(configureCountAfterDisconnect).toBeGreaterThan(configureCountBeforeDisconnect);

    h.avatarCacheFiles.set(JSON.stringify(['', secondaryUrl]), 'file:///Caches/avatars/late-third.png');
    await act(async () => {
      releaseSecondary(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(native.configure.mock.calls.length).toBe(configureCountAfterDisconnect);
  });

  it('falls back to phone-cached teammate media avatars when cloud actor.avatar is empty', async () => {
    const mediaUrl = 'cindy-media://local/portrait.png';
    h.cachedTeammateAvatars.set('pc-2:bot-2', { kind: 'media', value: mediaUrl, fallbackText: 'O' });
    h.avatarCacheFiles.set(JSON.stringify(['pc-2', mediaUrl]), 'file:///Caches/avatars/local-portrait.png');

    await mountBoth();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.storeAvatar).not.toHaveBeenCalled();
    const rows = native.configure.mock.calls.at(-1)?.[1] as Array<Record<string, string>>;
    expect(rows.find((row) => row.id === 'another')?.avatarUri).toBe(
      'file:///Caches/avatars/local-portrait.png',
    );
  });
});

describe('CarPlay mute toggle and state update throttling', () => {
  it('routes toggleMute to the active call, syncs native.setMuted, and avoids redundant native.update calls on audio level ticks', async () => {
    await mountBoth();
    await emitCommand('start');
    await vi.waitFor(() => expect(native.update).toHaveBeenLastCalledWith(h.scope, 'listening'));

    const updateCountAtListening = native.update.mock.calls.length;
    const transcriptCountAtListening = native.setTranscript.mock.calls.length;
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    // Simulate rapid 60ms audio input level updates during listening — CarPlay state stays 'listening'
    // and unchanged transcripts skip payload reconstruction / JSON.stringify completely.
    const pcm = new ArrayBuffer(640);
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        vi.advanceTimersByTime(100);
        h.audioCallbacks?.onChunk({ pcm16: pcm, trace: { capturedAt: i * 100 } });
        await Promise.resolve();
      });
    }
    expect(native.update.mock.calls.length).toBe(updateCountAtListening);
    expect(native.setTranscript.mock.calls.length).toBe(transcriptCountAtListening);
    expect(stringifySpy).not.toHaveBeenCalled();
    stringifySpy.mockRestore();

    // Tapping Mute on CarPlay toggles the voice call mute state and updates native CarPlay chrome.
    await emitCommand('toggleMute');
    await vi.waitFor(() => expect(native.setMuted).toHaveBeenLastCalledWith(h.scope, true));
    expect(h.audioHandle.setCaptureMuted).toHaveBeenCalledWith(true);

    // Tapping Unmute restores microphone capture and clears native muted chrome.
    await emitCommand('toggleMute');
    await vi.waitFor(() => expect(native.setMuted).toHaveBeenLastCalledWith(h.scope, false));
    expect(h.audioHandle.setCaptureMuted).toHaveBeenLastCalledWith(false);
  });

  it('publishes each buddy’s host computer name and live online status in configure rows', async () => {
    await mountBoth();
    const rows = native.configure.mock.calls.at(-1)?.[1] as Array<Record<string, string>>;
    expect(rows.find((row) => row.id === 'cindy')).toMatchObject({
      hostName: 'Dash’s Mac Studio',
      hostOnline: '1',
    });
    expect(rows.find((row) => row.id === 'another')).toMatchObject({
      hostName: 'Home Mac mini',
      hostOnline: '0',
    });
  });

  it('streams live call transcript newest-first during calls and clears transcript when idle', async () => {
    await mountBoth();
    // Idle state must never expose transcript entries.
    expect(native.setTranscript).toHaveBeenLastCalledWith(h.scope, { liveDraft: '', items: [] });

    await emitCommand('start');
    await vi.waitFor(() => expect(native.update).toHaveBeenLastCalledWith(h.scope, 'listening'));
    const callId = mobileVoiceCallStore.getState().snapshot.callId!;

    await act(async () => {
      for (const listener of h.pushListeners) {
        listener('pc', { callId, event: { type: 'draft', text: '正在查看构建进度' } });
        listener('pc', {
          callId,
          event: {
            type: 'call-record',
            record: {
              callId,
              startedAt: 1_700_000_000_000,
              turns: [
                { id: 'u1', role: 'user', text: '帮我查一下 PR 14088', at: 1_700_000_001_000 },
                { id: 'a1', role: 'assistant', text: '所有测试都通过了', at: 1_700_000_004_000 },
              ],
              handoffs: [
                { id: 'h1', inputId: 'u1', text: '帮我查一下 PR 14088', state: 'completed' },
              ],
            },
          },
        });
      }
      await Promise.resolve();
    });

    const latestPayload = native.setTranscript.mock.calls.at(-1)?.[1] as {
      liveDraft: string;
      items: Array<Record<string, string>>;
    };
    expect(latestPayload.liveDraft).toBe('正在查看构建进度');
    // Newest-first order: assistant reply at index 0, user turn + handoff state at index 1.
    expect(latestPayload.items.map((item) => item.id)).toEqual(['a1', 'u1']);
    expect(latestPayload.items[0]).toMatchObject({ kind: 'assistant', text: '所有测试都通过了' });
    expect(latestPayload.items[1]).toMatchObject({
      kind: 'user',
      text: '帮我查一下 PR 14088',
      handoffState: 'completed',
    });

    // Ending the call clears the live transcript back to empty.
    await emitCommand('cancel');
    await vi.waitFor(() =>
      expect(native.setTranscript).toHaveBeenLastCalledWith(h.scope, { liveDraft: '', items: [] }),
    );
  });
});
