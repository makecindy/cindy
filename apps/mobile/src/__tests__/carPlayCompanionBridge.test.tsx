// @vitest-environment jsdom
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
  recent: [] as Array<Record<string, unknown>>,
  pending: [] as unknown[],
  freshPending: [] as unknown[] | null,
  messages: [] as unknown[],
  sessionListeners: new Set<() => void>(),
  phases: new Map<string, string>(),
  subscribe: vi.fn(async (_owner: string, _device: string, _topics: string[], _options?: { backgroundSessions?: boolean }) => {}),
  unsubscribe: vi.fn(async (_owner: string, _device: string, _topics: string[]) => {}),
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
    if (raw.includes('cindy.webp')) return { uri: 'file:///App.app/assets/bot-presets/cindy.webp' };
    if (raw.includes('dash.webp')) return { uri: 'file:///App.app/assets/bot-presets/dash.webp' };
    if (raw.includes('lizi.webp')) return { uri: 'file:///App.app/assets/bot-presets/lizi.webp' };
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
      homeDeviceId: 'pc',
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
  setRecent: vi.fn(async (_scope: string, _rows: import('@/carplay/recent').CarPlayRecent[]) => {}),
  stopReading: vi.fn(async (_scope: string) => {}),
  speak: vi.fn(async (_scope: string, _id: string, _text: string) => true),
  setTranscript: vi.fn(async (_scope: string, _payload: { liveDraft: string; items: Array<Record<string, unknown>> }) => {}),
  addListener: (event: string, callback: (value: any) => void) => {
    h.events.set(event, callback);
    return { remove: () => h.events.delete(event) };
  },
}));

vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: {
    getHomeSessions: () => h.recent,
    getVisibleSessions: () => h.recent,
    getPendingInteractions: () => h.pending,
    syncPendingInteractions: async (_session: string, _device: string, read: () => Promise<unknown[]>, current: () => boolean) => {
      const before = h.pending;
      const snapshot = await read();
      if (!current() || !Array.isArray(snapshot)) return false;
      if (before === h.pending) h.pending = snapshot;
      h.sessionListeners.forEach(listener => listener());
      return true;
    },
    getSessionLiveActivity: (id: string, device: string) => ({ phase: h.phases.get(device + ':' + id) }),
    isSessionRunning: (id: string, device: string) => h.phases.get(device + ':' + id) === 'running',
    subscribe: (listener: () => void) => {
      h.sessionListeners.add(listener);
      return () => h.sessionListeners.delete(listener);
    },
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
  initReactI18next: { type: '3rdParty', init: () => undefined },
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
    subscribe: h.subscribe,
    unsubscribe: h.unsubscribe,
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

const emitConnection = async (connected: boolean, active: boolean) => {
  await act(async () => {
    h.events.get('connection')?.({ connected, active });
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
  h.recent = [];
  h.pending = [];
  h.freshPending = [];
  h.messages = [];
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
  h.phases.clear();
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
    if (channel === 'maker:get-pending-interactions') return h.freshPending;
    if (channel === 'local-db:messages:list') return h.messages;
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
  it('attaches when the first CarPlay scene connects after the phone app has mounted', async () => {
    native.enabled = false;
    await mountBoth();
    expect(native.attach).not.toHaveBeenCalled();

    await act(async () => {
      native.enabled = true;
      h.events.get('enabledChanged')?.(undefined);
    });

    expect(native.attach).toHaveBeenCalledTimes(1);
    expect(native.getConnection).toHaveBeenCalledTimes(1);
  });

  it('waits for a tap before opening the microphone on the saved buddy', async () => {
    h.saved = 'another';
    await mountBoth();
    expect(lastStartedCallId()).toBe('');
    expect(native.microphoneGranted).not.toHaveBeenCalled();
    await emitCommand('start');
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
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'another', 'ready');

    await emitConnection(false, false);
    expect(mobileVoiceCallStore.getState().target?.sessionId).toBe('phone-session');
    expect(h.audioHandle.stop).not.toHaveBeenCalled();

    await emitConnection(true, true);
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'listening');
    await emitCommand('cancel');
    expect(mobileVoiceCallStore.getState().target).toBeNull();
    expect(h.audioHandle.stop).toHaveBeenCalledOnce();
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'ready');
  });

  it('stops a car-owned microphone when its voice screen disappears and does not redial', async () => {
    await mountBoth();
    await emitCommand('start');
    expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('listening');
    await emitConnection(true, false);
    expect(mobileVoiceCallStore.getState().target).toBeNull();
    expect(h.audioHandle.stop).toHaveBeenCalledOnce();
    await emitCommand('start');
    await emitConnection(true, true);
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'ready');
    expect(h.invoke.mock.calls.filter(
      ([, ch, args]) => ch === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start',
    )).toHaveLength(1);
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

  it('identifies a renamed bucket-only Cindy from the owning computer', async () => {
    h.actors = [{ ...h.actors[0], externalId: 'renamed-cindy' }];
    api.client.cindyCompanionIds = async () => [];
    h.invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:get-pending-interactions') return Promise.resolve(h.freshPending);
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
      { ...h.actors[0], externalId: 'renamed-cindy' },
      { ...h.actors[0], id: 'other', externalId: 'another' },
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
    expect(h.holdReleases[0]).not.toHaveBeenCalled();
    await emitConnection(true, false);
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

    await emitConnection(false, false);
    expect(h.audioHandle.setAllowBackground).toHaveBeenLastCalledWith(false);
    expect(mobileVoiceCallStore.getState().snapshot.phase).toBe('paused');
    expect(h.audioHandle.stop).toHaveBeenCalledTimes(3);
  });

  it('only switches companions after hangup and waits for the previous end before the next tap can dial', async () => {
    let releaseFirstEnd!: () => void;
    let firstEndInvoked = false;
    h.invoke.mockImplementation((deviceId, channel, args, options) => {
      options?.preSend?.();
      if (channel === 'maker:get-pending-interactions') return Promise.resolve(h.freshPending);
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
    await emitCommand('start');
    await vi.waitFor(() => expect(native.update).toHaveBeenLastCalledWith(h.scope, 'listening'));

    await emitCommand('select:cindy');
    expect(firstEndInvoked).toBe(false);

    await emitCommand('select:another');
    expect(firstEndInvoked).toBe(false);
    expect(h.saved).not.toBe('another');
    await emitCommand('cancel');
    await emitCommand('select:another');
    await emitCommand('start');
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
      if (channel === 'maker:get-pending-interactions') return Promise.resolve(h.freshPending);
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
    await emitCommand('start');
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
    await emitCommand('start');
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
      if (channel === 'maker:get-pending-interactions') return Promise.resolve(h.freshPending);
      if (channel === 'local-db:bots:get') {
        return { id: args?.[0], status: 'active', canonicalSessionId: 'sess-cindy' };
      }
      if (channel === DL_VOICE_CALL_CHANNEL && args?.[0]?.op === 'start') {
        throw Object.assign(new Error(errorCode), { code: errorCode });
      }
      return { ok: true };
    });

    await mountBoth();
    await emitCommand('start');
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

  it('shows the parked microphone hint on an explicit tap without opening a call', async () => {
    h.appState = 'background';
    h.micGranted = false;
    await mountBoth();
    await emitCommand('start');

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

it('checks credentials when CarPlay connects after startup and waits for unlock', async () => {
  native.enabled = false;
  h.readable = false;
  const view = renderHook(() => useCarPlayLaunchGate());
  expect(view.result.current).toBeNull();
  expect(native.prepareConnectionCredentials).not.toHaveBeenCalled();

  await act(async () => {
    native.enabled = true;
    h.events.get('enabledChanged')?.(undefined);
  });
  expect(view.result.current).toBe(false);
  expect(native.prepareConnectionCredentials).toHaveBeenCalledTimes(1);
  expect(native.bootStatus).toHaveBeenLastCalledWith('unlock');

  await act(async () => {
    h.readable = true;
    h.events.get('protectedData')?.(undefined);
  });
  expect(view.result.current).toBe(true);
  expect(native.bootStatus).toHaveBeenLastCalledWith('connecting');
});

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
      { id: 'cindy', name: 'Cindy', avatarText: 'C', avatarUri: 'file:///App.app/assets/bot-presets/cindy.webp', hostName: 'Dash’s Mac Studio', hostOnline: '1' },
      { id: 'dash', name: 'Dash', avatarText: 'D', avatarUri: 'file:///App.app/assets/bot-presets/dash.webp', hostName: 'Dash’s Mac Studio', hostOnline: '1' },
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

    await emitCommand('toggleMute');
    await vi.waitFor(() => expect(native.setMuted).toHaveBeenLastCalledWith(h.scope, true));
    expect(h.audioHandle.setCaptureMuted).toHaveBeenCalledWith(true);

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

  it('keeps live drafts, handoffs and assistant responses off the car display', async () => {
    await mountBoth();
    expect(native.setTranscript).not.toHaveBeenCalled();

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

    expect(native.setTranscript).not.toHaveBeenCalled();
    expect(JSON.stringify(native.configure.mock.calls)).not.toContain('所有测试都通过了');
    await emitCommand('cancel');
    expect(native.setTranscript).not.toHaveBeenCalled();
  });
});

describe('CarPlay recents', () => {
  beforeEach(() => {
    h.recent = [{
      id: 'trip', canonicalDeviceId: 'pc', status: 'active', title: '周末行程', workspaceKind: 'dialogue', updatedAt: '2026-10-10',
    }];
    h.messages = [{ id: 'last', role: 'assistant', content: '## 行程\n第一站是西湖。\n请查看附件。' }];
  });

  it('blocks a car-only call on a matching activity push without an open iPhone task', async () => {
    h.recent = [];
    await mountBoth();
    await emitCommand('start');
    expect(h.subscribe).toHaveBeenCalledWith(expect.any(String), 'pc', ['sessions'], { backgroundSessions: true });
    const notify = async (device: string) => act(async () => {
      h.phases.set(device + ':sess-cindy', 'needs-interaction');
      h.sessionListeners.forEach(listener => listener());
    });
    await notify('pc-2');
    expect(h.audioHandle.stop).not.toHaveBeenCalled();
    await notify('pc');
    expect(h.pending).toEqual([]);
    expect(h.audioHandle.stop).toHaveBeenCalledOnce();
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'phoneOnly');
    expect(h.invoke.mock.calls.some(([, channel]) => channel.includes('resolve'))).toBe(false);
  });

  it('keeps recents current while locked and releases each scene subscription exactly once', async () => {
    h.appState = 'background';
    h.phases.set('pc:trip', 'running');
    const view = await mountBoth();
    await emitConnection(true, true);
    expect(h.subscribe).toHaveBeenCalledTimes(1);
    expect(h.subscribe).toHaveBeenCalledWith(expect.any(String), 'pc', ['sessions'], { backgroundSessions: true });
    expect(h.holdReleases).toHaveLength(1);
    expect(h.holdReleases[0]).not.toHaveBeenCalled();
    expect(native.setRecent.mock.calls.at(-1)?.[1][0].status).toBe('running');
    await emitCommand('read:1');
    expect(native.speak).not.toHaveBeenCalled();
    await act(async () => {
      h.phases.set('pc:trip', 'completed');
      h.sessionListeners.forEach(listener => listener());
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(native.setRecent.mock.calls.at(-1)?.[1][0].status).toBe('conversation');
    await emitCommand('read:1');
    expect(native.speak).toHaveBeenCalledOnce();
    await emitCommand('readFinished:1');
    await emitConnection(true, false);
    expect(h.holdReleases[0]).toHaveBeenCalledOnce();
    expect(h.unsubscribe).toHaveBeenCalledWith(h.subscribe.mock.calls[0][0], 'pc', ['sessions']);
    await emitConnection(false, false);
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
    await emitConnection(true, true);
    expect(h.subscribe).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(h.unsubscribe).toHaveBeenCalledTimes(2);
    expect(h.holdReleases[1]).toHaveBeenCalledOnce();
  });

  it('shows only compact metadata and continues on the exact computer and original session', async () => {
    await mountBoth();
    expect(native.setRecent).toHaveBeenLastCalledWith(h.scope, [
      { id: '1', title: '周末行程', status: 'conversation' },
    ]);
    await emitCommand('resume:1');
    expect(mobileVoiceCallStore.getState().target).toMatchObject({
      kind: 'session', sessionId: 'trip', deviceId: 'pc', origin: 'carplay',
    });
    expect(h.invoke.mock.calls.some(([, channel]) => channel === 'local-db:bots:get')).toBe(false);
    expect(h.startVoiceCallAudio).toHaveBeenCalledOnce();
    await act(async () => {
      h.pending = [{ request: { kind: 'permission' } }];
      h.sessionListeners.forEach(listener => listener());
    });
    expect(h.audioHandle.stop).toHaveBeenCalledOnce();
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'phoneOnly');
    expect(h.invoke.mock.calls.some(([, channel]) => channel.includes('resolve'))).toBe(false);
  });

  it.each([
    { source: 'bot', companion: { role: 'routine' } },
    { remoteHostId: 'ssh-host' },
    { source: 'shared' },
    { agentDeviceId: 'other-computer' },
  ])('offers only playback for a task without a host voice binding %j', async fields => {
    Object.assign(h.recent[0], fields);
    await mountBoth();
    expect(native.setRecent.mock.calls.at(-1)?.[1]).toEqual([
      { id: '1', title: '周末行程', status: 'conversation', mode: 'listenOnly' },
    ]);
    await emitCommand('resume:1');
    expect(native.microphoneGranted).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.startVoiceCallAudio).not.toHaveBeenCalled();
    await emitCommand('read:1');
    expect(native.speak).toHaveBeenCalledWith(h.scope, '1', '第一站是西湖。');
  });

  it('allows a shared provider but rechecks voice eligibility after the async lookup', async () => {
    h.recent[0].agentDeviceId = 'share:provider';
    await mountBoth();
    expect(native.setRecent.mock.calls.at(-1)?.[1][0].mode).toBeUndefined();
    h.invoke.mockImplementationOnce(async () => {
      h.recent[0].remoteHostId = 'ssh-host';
      return [];
    });
    await emitCommand('resume:1');
    expect(h.invoke).toHaveBeenCalledOnce();
    expect(h.startVoiceCallAudio).not.toHaveBeenCalled();
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'unavailableTask');
  });

  it('reads the latest task answer past a synthetic voice call record', async () => {
    h.messages.unshift({ role: 'assistant', content: '', agentMeta: { voiceCall: { callId: 'ended' } } });
    await mountBoth();
    await emitCommand('read:1');
    expect(native.speak).toHaveBeenCalledWith(h.scope, '1', '第一站是西湖。');
  });

  it.each([
    ['a background turn', { turnScope: 'background' }],
    ['a subagent', { parentToolUseId: 'toolu_subagent_1' }],
    ['a persisted subagent parentUuid', { parentUuid: 'toolu_subagent_2' }],
  ])('reads the main task answer instead of %s output that is newer', async (_name, agentMeta) => {
    h.messages.unshift(
      { role: 'assistant', content: '后台整理已经完成。', agentMeta },
      { role: 'user', content: '请去整理后台资料', agentMeta },
    );
    await mountBoth();
    await emitCommand('read:1');
    expect(native.speak).toHaveBeenCalledWith(h.scope, '1', '第一站是西湖。');
  });

  it.each(['user', 'error'])('does not read past a newer %s after a call ends', async role => {
    h.messages.unshift(
      { role: 'assistant', content: '', agentMeta: { voiceCall: { callId: 'ended' } } },
      { role, content: '下一站在哪里？' },
    );
    await mountBoth();
    await emitCommand('read:1');
    expect(native.speak).not.toHaveBeenCalled();
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'noResult');
  });

  it('speaks only the latest conclusion on request without opening the mic or adding another hold', async () => {
    h.micGranted = false;
    await mountBoth();
    await emitCommand('read:1');
    expect(native.speak).toHaveBeenCalledWith(h.scope, '1', '第一站是西湖。');
    expect(h.invoke).toHaveBeenCalledWith('pc', 'local-db:messages:list', ['trip', { limit: 8 }], expect.objectContaining({ noResultCache: true }));
    expect(h.holdReleases).toHaveLength(1);
    expect(h.holdReleases[0]).not.toHaveBeenCalled();
    expect(native.microphoneGranted).not.toHaveBeenCalled();
    expect(h.startVoiceCallAudio).not.toHaveBeenCalled();
    await emitCommand('readFinished:1');
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'ready');
  });

  it('stops the reader immediately when a phone call takes over and ignores its late completion', async () => {
    await mountBoth();
    await emitCommand('read:1');
    await act(async () => {
      mobileVoiceCallStore.startCall({
        deviceId: 'pc', deviceName: 'Mac', sessionId: 'independent', kind: 'session', botName: 'Work',
      });
    });
    expect(native.stopReading).toHaveBeenCalledWith(h.scope);
    await emitCommand('readFinished:1');
    expect(mobileVoiceCallStore.getState().target?.sessionId).toBe('independent');
  });

  it('returns to ready after a successful recent action clears an earlier failure', async () => {
    h.messages = [{ role: 'user', content: '在哪里集合？' }];
    await mountBoth();
    await emitCommand('read:1');
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'noResult');

    h.messages = [{ id: 'last', role: 'assistant', content: '第一站是西湖。' }];
    await emitCommand('read:1');
    expect(native.speak).toHaveBeenCalledWith(h.scope, '1', '第一站是西湖。');
    await emitCommand('readFinished:1');
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'ready');
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'ready');

    h.messages = [{ role: 'user', content: '在哪里集合？' }];
    await emitCommand('read:1');
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'noResult');
    await emitCommand('resume:1');
    expect(mobileVoiceCallStore.getState().target).toMatchObject({ sessionId: 'trip', origin: 'carplay' });
    await emitCommand('cancel');
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'ready');
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'ready');
  });

  it('keeps no-companions after finishing a read or hanging up a resumed session', async () => {
    h.actors = [];
    await mountBoth();
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, [], '', 'noCompanions');
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'unavailable');

    await emitCommand('read:1');
    expect(native.speak).toHaveBeenCalledWith(h.scope, '1', '第一站是西湖。');
    await emitCommand('readFinished:1');
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, [], '', 'noCompanions');
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'unavailable');

    await emitCommand('resume:1');
    expect(mobileVoiceCallStore.getState().target).toMatchObject({ sessionId: 'trip', origin: 'carplay' });
    await emitCommand('cancel');
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, [], '', 'noCompanions');
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'unavailable');
  });

  it('keeps the connection-failed retry after finishing a read without a selected companion', async () => {
    api.client.actors = async () => {
      throw new Error('offline');
    };
    await mountBoth();
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, [], '', 'connectionFailed');
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'unavailable');

    await emitCommand('read:1');
    expect(native.speak).toHaveBeenCalledWith(h.scope, '1', '第一站是西湖。');
    await emitCommand('readFinished:1');
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, [], '', 'connectionFailed');
    expect(native.update).toHaveBeenLastCalledWith(h.scope, 'unavailable');
  });

  it.each(['noCompanions', 'connectionFailed'] as const)(
    'restores %s after a transient failure and a later successful recent read',
    async initialReason => {
      if (initialReason === 'noCompanions') {
        h.actors = [];
      } else {
        api.client.actors = async () => {
          throw new Error('offline');
        };
      }
      h.messages = [{ role: 'user', content: '在哪里集合？' }];
      await mountBoth();
      await emitCommand('read:1');
      expect(native.configure).toHaveBeenLastCalledWith(h.scope, [], '', 'noResult');
      expect(native.update).toHaveBeenLastCalledWith(h.scope, 'unavailable');

      h.messages = [{ id: 'last', role: 'assistant', content: '第一站是西湖。' }];
      await emitCommand('read:1');
      expect(native.speak).toHaveBeenCalledWith(h.scope, '1', '第一站是西湖。');
      await emitCommand('readFinished:1');
      expect(native.configure).toHaveBeenLastCalledWith(h.scope, [], '', initialReason);
      expect(native.update).toHaveBeenLastCalledWith(h.scope, 'unavailable');
    },
  );

  it('recovers if the native voice screen becomes unavailable before the result arrives', async () => {
    native.speak.mockResolvedValueOnce(false);
    await mountBoth();
    await emitCommand('read:1');
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'voiceFailed');
    await emitCommand('read:1');
    expect(native.speak).toHaveBeenCalledTimes(2);
  });

  it.each(['password: redacted', 'https://example.org', '请记录验证码 123456', '| first | second |', '~~~js\\nrun()\\n~~~'])(
    'does not read sensitive data, code or tables aloud (%s)', async content => {
      h.messages = [{ id: 'last', role: 'assistant', content }];
      await mountBoth();
      await emitCommand('read:1');
      expect(native.speak).not.toHaveBeenCalled();
    },
  );

  it('publishes eight entries at most, newest first, and caps the on-demand speech', async () => {
    h.recent = Array.from({ length: 11 }, (_, i) => ({
      id: 'task-' + i, canonicalDeviceId: 'pc', status: 'active', title: 'Task ' + i, updatedAt: new Date(i * 1000).toISOString(),
    }));
    h.messages = [{ id: 'last', role: 'assistant', content: '行程'.repeat(60) }];
    await mountBoth();
    expect(native.setRecent.mock.calls.at(-1)?.[1]).toHaveLength(8);
    expect(native.setRecent.mock.calls.at(-1)?.[1][0].title).toBe('Task 10');
    await emitCommand('read:1');
    expect(native.speak.mock.calls.at(-1)?.[2]).toHaveLength(50);
  });

  it('blocks stale, missing and mismatched targets before executing a command', async () => {
    await mountBoth();
    h.recent[0].canonicalDeviceId = 'pc-2';
    await emitCommand('resume:1');
    await emitCommand('read:2');
    await emitCommand('resume:trip');
    expect(h.invoke).not.toHaveBeenCalled();
    expect(native.speak).not.toHaveBeenCalled();
  });

  it('drops responses after disconnect even if the connection returns immediately', async () => {
    await mountBoth();
    let finish!: (messages: unknown[]) => void;
    h.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await emitCommand('read:1');
    await emitConnection(false, false);
    await emitConnection(true, true);
    await act(async () => { finish(h.messages); });
    expect(native.speak).not.toHaveBeenCalled();
    expect(h.holdReleases[0]).toHaveBeenCalledOnce();
    expect(h.holdReleases[1]).not.toHaveBeenCalled();
  });

  it.each(['read:1', 'resume:1', 'start'])('requires phone confirmation on a fresh pending request for %s', async action => {
    await mountBoth();
    h.freshPending = [{ request: { kind: 'permission', toolName: 'Delete' } }];
    await emitCommand(action);
    expect(native.speak).not.toHaveBeenCalled();
    expect(h.startVoiceCallAudio).not.toHaveBeenCalled();
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'phoneOnly');
    expect(h.invoke.mock.calls.some(([, channel]) => channel.includes('resolve'))).toBe(false);
  });

  it.each(['refreshRecent:1', 'refresh'])('rechecks a cached approval on %s without resuming automatically', async action => {
    await mountBoth();
    h.pending = [{ request: { kind: 'permission', requestId: 'old' } }];
    await act(async () => {
      h.sessionListeners.forEach(listener => listener());
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(native.setRecent.mock.calls.at(-1)?.[1][0].status).toBe('phoneOnly');
    await emitCommand(action);
    expect(h.invoke).toHaveBeenCalledWith('pc', 'maker:get-pending-interactions', ['trip'], expect.objectContaining({ noResultCache: true }));
    expect(native.setRecent.mock.calls.at(-1)?.[1][0].status).toBe('conversation');
    expect(h.startVoiceCallAudio).not.toHaveBeenCalled();
    expect(native.speak).not.toHaveBeenCalled();
    await emitCommand('read:1');
    expect(native.speak).toHaveBeenCalledOnce();
  });

  it('starts a buddy call after the computer clears a previously cached request', async () => {
    await mountBoth();
    h.pending = [{ request: { kind: 'permission', requestId: 'old' } }];
    await emitCommand('start');
    expect(h.pending).toEqual([]);
    expect(h.startVoiceCallAudio).toHaveBeenCalledOnce();
  });

  it('keeps a new approval received while reading an older empty snapshot', async () => {
    await mountBoth();
    h.invoke.mockImplementationOnce(async () => {
      h.pending = [{ request: { kind: 'permission', requestId: 'new' } }];
      return [];
    });
    await emitCommand('resume:1');
    expect(h.startVoiceCallAudio).not.toHaveBeenCalled();
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'phoneOnly');
  });

  it('discards a stale pending lookup after leaving the scene', async () => {
    await mountBoth();
    h.pending = [{ request: { kind: 'permission', requestId: 'old' } }];
    let finish!: (list: unknown[]) => void;
    h.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await emitCommand('refreshRecent:1');
    await emitConnection(true, false);
    await act(async () => { finish([]); });
    expect(h.pending).toHaveLength(1);
    expect(h.startVoiceCallAudio).not.toHaveBeenCalled();
    expect(native.speak).not.toHaveBeenCalled();
  });

  it.each(['\x60\x60\x60js\n' + 'const a = true;\n'.repeat(50) + '\x60\x60\x60', '| 路线 | 站名 |\n'.repeat(80)])(
    'finds the conclusion after a long block without speaking the block',
    async block => {
      h.messages = [{ id: 'long', role: 'assistant', content: { text: block + '\n从北门出发。请准时到达。' } }];
      await mountBoth();
      await emitCommand('read:1');
      expect(native.speak).toHaveBeenCalledWith(h.scope, '1', '从北门出发。');
    },
  );

  it('keeps sensitive details beyond the Watch preview out of speech', async () => {
    h.messages = [{ id: 'long', role: 'assistant', content: { message: '| 路线 | 站名 |\n'.repeat(80) + '验证码 123456' } }];
    await mountBoth();
    await emitCommand('read:1');
    expect(native.speak).not.toHaveBeenCalled();
  });

  it('fails closed when the remote approval state cannot be determined', async () => {
    h.freshPending = null;
    await mountBoth();
    await emitCommand('resume:1');
    expect(h.startVoiceCallAudio).not.toHaveBeenCalled();
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'phoneOnly');
  });

  it('filters hidden, private and duplicate entries and never reads an earlier turn for a new request', async () => {
    const trip = h.recent[0];
    h.recent.push(trip, { ...trip, id: 'archived', status: 'archived' }, { ...trip, id: 'hidden', hiddenAt: 1 },
      { ...trip, id: 'private', title: 'secret: redacted' }, { ...trip, id: 'worker', orcaRole: 'worker' });
    h.messages.unshift({ role: 'user', id: 'new', content: '在哪里集合？' });
    await mountBoth();
    expect(native.setRecent.mock.calls.at(-1)?.[1]).toHaveLength(1);
    await emitCommand('read:1');
    expect(native.speak).not.toHaveBeenCalled();
    expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'noResult');
  });

  it.each([
    ['paused', 'read:1'],
    ['paused', 'resume:1'],
    ['paused', 'start'],
    ['error', 'read:1'],
    ['error', 'resume:1'],
    ['error', 'start'],
  ] as const)(
    'reports busy for %s phone call on %s and restores ready to start a new call once the phone call ends',
    async (phase, action) => {
      await mountBoth();
      if (phase === 'error') {
        h.startVoiceCallAudio.mockRejectedValueOnce(new Error('audio failed'));
      }
      await act(async () => {
        mobileVoiceCallStore.startCall({
          deviceId: 'pc',
          deviceName: 'Mac',
          sessionId: 'phone-call',
          kind: 'session',
          botName: 'Work',
        });
        await Promise.resolve();
      });
      if (phase === 'paused') {
        await emitAppState('background');
        await emitConnection(false, false);
        await emitAppState('active');
        await emitConnection(true, true);
      }
      expect(mobileVoiceCallStore.getState().snapshot.phase).toBe(phase);
      native.stopReading.mockClear();
      native.configure.mockClear();
      native.update.mockClear();
      h.startVoiceCallAudio.mockClear();

      await emitCommand(action);

      expect(native.speak).not.toHaveBeenCalled();
      if (action === 'read:1') {
        expect(native.stopReading).toHaveBeenCalledWith(h.scope);
      }
      expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'busy');
      expect(native.update).toHaveBeenLastCalledWith(h.scope, 'unavailable');

      await act(async () => {
        mobileVoiceCallStore.endCall();
        await Promise.resolve();
      });
      expect(native.configure).toHaveBeenLastCalledWith(h.scope, expect.any(Array), 'cindy', 'ready');
      expect(native.update).toHaveBeenLastCalledWith(h.scope, 'ready');

      await emitCommand('start');
      expect(h.startVoiceCallAudio).toHaveBeenCalledTimes(1);
    },
  );
});
