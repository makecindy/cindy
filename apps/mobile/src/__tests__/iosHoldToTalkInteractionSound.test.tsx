// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { DL_VOICE_CALL_CHANNEL } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComposerHoldToTalk, ComposerHoldToTalkOptions } from '@/session/useComposerHoldToTalk';

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  createController: vi.fn(),
  playEndCue: vi.fn(),
  props: null as Record<string, any> | null,
  module: {
    supported: false,
    externalOverlaySupported: true,
    tapOverlaySupported: true,
    availability: vi.fn(async () => 'unsupported'),
    presentExternalTapOverlay: vi.fn(async () => true),
    updateExternalOverlay: vi.fn(),
    dismissExternalOverlay: vi.fn(),
    addListener: vi.fn(() => ({ remove: () => undefined })),
  },
  listeners: new Set<() => void>(),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
  },
}));
vi.mock('expo', () => ({
  requireOptionalNativeModule: () => h.module,
  requireNativeView: () => (props: Record<string, any>) => {
    h.props = props;
    return null;
  },
}));
vi.mock('expo-constants', () => ({
  default: { nativeAppVersion: '1.2.3', expoConfig: { version: '1.2.3' } },
}));
vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageTag: 'zh-Hans-CN' }],
}));
vi.mock('expo-audio', () => ({
  getRecordingPermissionsAsync: vi.fn(async () => ({ granted: true, canAskAgain: true })),
  requestRecordingPermissionsAsync: vi.fn(async () => ({ granted: true, canAskAgain: true })),
}));
vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  Keyboard: { dismiss: vi.fn() },
  Platform: { OS: 'ios' },
  PanResponder: { create: (config: Record<string, unknown>) => ({ panHandlers: config }) },
  processColor: (value: string) => Number.parseInt(value.slice(1), 16),
  StyleSheet: { absoluteFill: {}, create: (styles: unknown) => styles },
  View: (props: Record<string, unknown>) => createElement('div', { 'data-testid': props.testID }),
}));
vi.mock('@/config/env', () => ({
  AUTH_REGION: 'global',
  VOICE_API_BASE_URL: 'https://voice.example.com/',
  getActiveMobileSessionRealm: () => 'global',
}));
vi.mock('@/auth/secureStorage', () => ({
  getSecureItem: vi.fn(async () => null),
  setSecureItem: vi.fn(async () => undefined),
  deleteSecureItem: vi.fn(async () => undefined),
}));
vi.mock('@/i18n', () => ({
  i18n: { language: 'zh-CN', t: (key: string) => key },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/theme', () => ({
  useTheme: () => ({
    mode: 'dark',
    colors: {
      surface: '#121212', surfaceElevated: '#1E1E1E', textPrimary: '#EDEDED',
      textSecondary: '#BDBDBD', textTertiary: '#999999', border: '#383838',
      cta: '#EDEDED', ctaText: '#121212',
    },
  }),
}));
vi.mock('@/platform/haptics', () => ({ playHaptic: vi.fn() }));
vi.mock('@/voice-call/mobileVoiceCallStore', () => ({
  mobileVoiceCallStore: {
    subscribe: (listener: () => void) => {
      h.listeners.add(listener);
      return () => h.listeners.delete(listener);
    },
    isActiveOrVisible: () => false,
  },
}));
vi.mock('@/device-link/useDeviceLinkActions', () => ({
  useDeviceLinkActions: () => ({ invoke: h.invoke }),
}));
vi.mock('@/session/mobileRealtimeAudio', () => ({
  isMobileRealtimeAudioAvailable: () => true,
  prewarmMobileRealtimeAudio: vi.fn(),
}));
vi.mock('@/session/mobileRealtimeAsrProvider', () => ({
  createMobileAsrProvider: () => ({
    start: async () => undefined,
    stop: async () => undefined,
    appendAudio: () => undefined,
    flushAudio: async () => undefined,
    onEvent: () => undefined,
    dispose: async () => undefined,
  }),
}));
vi.mock('@/session/mobileOnDeviceAsrProvider', () => ({
  createMobileOnDeviceAsrProvider: vi.fn(() => null),
  warmOnDeviceSpeechAssets: vi.fn(),
}));
vi.mock('@/session/mobileSpeakerFilter', () => ({
  createMobileSpeakerGate: vi.fn(async () => undefined),
  warmMobileSpeakerFilter: vi.fn(),
}));
vi.mock('@/session/mobileVoiceHistoryStore', () => ({
  getMobileVoiceInputHistoryForHost: async () => [] as string[],
  recordMobileVoiceInputHistoryForHost: async () => null,
  updateMobileVoiceInputHistoryEntryForHost: async () => undefined,
}));
vi.mock('@/session/mobileVoiceDictionaryCache', () => ({
  readCachedMobileVoiceDictionary: () => [],
  hydrateMobileVoiceDictionary: async () => undefined,
  refreshMobileVoiceDictionary: async () => undefined,
}));
vi.mock('@/session/mobileSpokenLocaleStore', () => ({
  hydrateMobileSpokenLocale: async () => undefined,
  recordObservedSpokenText: vi.fn(),
  resolveMobileOnDeviceSpeechLocale: () => 'zh-CN',
  subscribeMobileSpokenLocale: () => () => undefined,
}));
vi.mock('@/session/mobileVoiceStartup', () => ({
  resolveMobileVoiceRecordingPermission: async () => 'granted',
  waitForMobileVoiceAppActive: async () => 'active',
}));
vi.mock('@/session/mobileVoiceCue', () => ({
  playMobileVoiceInputEndCue: (...args: unknown[]) => h.playEndCue(...args),
}));
vi.mock('@/session/mobileVoiceController', () => ({
  createMobileVoiceControllerSession: (options: any) => h.createController(options),
  replayMobileVoiceAudio: vi.fn(),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const cleanups: Array<() => void> = [];

beforeEach(() => {
  h.invoke.mockReset().mockImplementation(async (_deviceId: string, channel: string, payload: unknown[]) => {
    expect(channel).toBe(DL_VOICE_CALL_CHANNEL);
    if (payload[0] && (payload[0] as { op?: string }).op === 'get-settings') {
      return { models: [], globalMode: 'speech', playInteractionSound: false };
    }
    throw new Error('unexpected invoke');
  });
  h.createController.mockReset().mockImplementation((options: any) => ({
    start: async () => undefined,
    currentDraft: () => '',
    stop: async () => {
      options.onReadyForEndCue?.();
      return '识别结果';
    },
    cancel: async () => undefined,
  }));
  h.playEndCue.mockReset();
  h.props = null;
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe('iOS hold-to-talk interaction sound', () => {
  async function mountHold() {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    const { createMobileHybridHoldToTalkDriver } = await import('@/session/mobileHybridHoldToTalk');
    const { useComposerHoldToTalk } = await import('@/session/useComposerHoldToTalk.ios');

    const auth = {
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: async () => { throw new Error('unexpected'); },
    };
    const driver = createMobileHybridHoldToTalkDriver({ getDeviceId: () => 'host-1', ...auth });
    const onAction = vi.fn();
    const onHoldActiveChange = vi.fn();
    const state: { current: ComposerHoldToTalk | null } = { current: null };
    function Probe() {
      state.current = useComposerHoldToTalk({
        enabled: true,
        onAction, onHoldActiveChange,
        hybridDriver: driver,
      } as ComposerHoldToTalkOptions);
      return state.current.element as never;
    }
    const root = createRoot(document.createElement('div'));
    await act(async () => { root.render(createElement(Probe)); });
    cleanups.push(() => act(() => root.unmount()));

    expect(state.current?.available).toBe(true);
    return { state, onAction, onHoldActiveChange };
  }

  it.each(['', '听写内容'])('closes the overlay on recognition failure and preserves "%s" without sending it', async text => {
    const { state, onAction, onHoldActiveChange } = await mountHold();
    const fail = async () => {
      const first = h.createController.mock.calls[0][0] as Parameters<
        typeof import('@/session/mobileVoiceController').createMobileVoiceControllerSession
      >[0];
      first.onStateChanged?.('error');
      first.onError?.('recognition failed');
    };
    h.module.dismissExternalOverlay.mockClear();
    await act(async () => {
      h.props!.onHoldStart({ nativeEvent: { tapMode: false, sessionId: 'first' } });
    });
    await vi.waitFor(() => expect(h.createController).toHaveBeenCalledOnce());
    expect(onHoldActiveChange).toHaveBeenLastCalledWith(true);
    await act(async () => {
      const first = h.createController.mock.calls[0][0];
      first.onStateChanged('listening');
      if (text) {
        first.onDraftChanged(text);
        first.onLiveTranscript({ settled: text, pending: '', source: 'cloud' });
      }
      await fail();
    });
    expect(h.module.dismissExternalOverlay).toHaveBeenCalledExactlyOnceWith('first');
    expect(onHoldActiveChange).toHaveBeenLastCalledWith(false);
    expect(state.current?.notice).toBe('failed');
    if (text) {
      expect(onAction).toHaveBeenCalledOnce();
      expect(onAction.mock.calls[0][0]).toMatchObject({ type: expect.stringMatching(/^(edit|restore)$/), text });
    } else {
      expect(onAction).not.toHaveBeenCalled();
    }
    await act(async () => {
      h.props!.onHoldStart({ nativeEvent: { tapMode: false, sessionId: 'second' } });
    });
    await vi.waitFor(() => expect(h.createController).toHaveBeenCalledTimes(2));
    await act(fail);
    expect(onHoldActiveChange).toHaveBeenLastCalledWith(true);
    expect(h.module.dismissExternalOverlay).toHaveBeenCalledOnce();
    expect(state.current?.notice).toBeNull();
  });

  it('reads the selected computer setting when the local cache is empty', async () => {
    const { onAction } = await mountHold();
    await act(async () => {
      h.props!.onHoldStart({ nativeEvent: { tapMode: false, sessionId: 'hold-1' } });
    });
    await vi.waitFor(() => expect(h.createController).toHaveBeenCalledTimes(1));
    await act(async () => {
      h.props!.onExternalAction({ nativeEvent: { sessionId: 'hold-1', kind: 'send' } });
    });
    expect(onAction).toHaveBeenCalledWith({ type: 'send', text: '识别结果' });
    expect(h.playEndCue).not.toHaveBeenCalled();
    expect(h.invoke).toHaveBeenCalledWith('host-1', DL_VOICE_CALL_CHANNEL, [{ op: 'get-settings' }],
      expect.objectContaining({ noResultCache: true }));

    await act(async () => {
      h.props!.onHoldStart({ nativeEvent: { tapMode: false, sessionId: 'hold-2' } });
    });
    await vi.waitFor(() => expect(h.createController).toHaveBeenCalledTimes(2));
    expect(h.createController.mock.calls[1]?.[0].credential.settings.playInteractionSound).toBe(false);
    await act(async () => {
      h.props!.onExternalAction({ nativeEvent: { sessionId: 'hold-2', kind: 'send' } });
    });
    expect(h.playEndCue).not.toHaveBeenCalled();
  }, 30000);
});
