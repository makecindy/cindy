// @vitest-environment jsdom
import { act, createElement, Fragment, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  canHoldToTalk,
  parseHoldToTalkOutcome,
  resolveHoldToTalkAction,
  resolveHoldToTalkSpeechLocale,
} from '@/session/composerHoldToTalk';
import type { ComposerHoldToTalk, ComposerHoldToTalkOptions, HoldToTalkHybridDriver } from '@/session/useComposerHoldToTalk';

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(),
  announce: vi.fn(),
  platform: 'ios' as 'ios' | 'android',
  realtimeAudioAvailable: true,
  panHandlers: null as Record<string, (...args: any[]) => any> | null,
  overlayActionListeners: new Set<(event: { sessionId?: string; kind?: string }) => void>(),
  module: {
    supported: true,
    availability: vi.fn(async (_locale: string) => 'ready'),
    externalOverlaySupported: false,
    tapOverlaySupported: false,
    presentExternalTapOverlay: vi.fn(async () => true),
    updateExternalOverlay: vi.fn(),
    dismissExternalOverlay: vi.fn(),
    addListener: vi.fn(),
  } as
    | {
      supported: boolean;
      externalOverlaySupported?: boolean;
      tapOverlaySupported?: boolean;
      tapOverlayMinimizeSupported?: boolean;
      availability: (locale: string) => Promise<string>;
      presentExternalTapOverlay?: (
        sessionId: string,
        limitSeconds: number,
        strings: Record<string, string>,
        palette: Record<string, number | boolean>,
      ) => Promise<boolean>;
      updateExternalOverlay?: (settled: string, pending: string, level: number, phase: string) => void;
      dismissExternalOverlay?: () => void;
      addListener?: (
        eventName: string,
        listener: (event: { sessionId?: string; kind?: string }) => void,
      ) => { remove: () => void };
    }
    | null,
  props: null as Record<string, any> | null,
  callActive: false,
  listeners: new Set<() => void>(),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
  },
}));
vi.mock('@/config/env', () => ({
  AUTH_REGION: 'global',
}));
vi.mock('expo', () => ({
  requireOptionalNativeModule: () => bridge.module,
  requireNativeView: () => (props: Record<string, any>) => {
    bridge.props = props;
    return null;
  },
}));
vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageTag: 'zh-Hans-CN' }],
}));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: bridge.announce },
  ActivityIndicator: () => null,
  Pressable: ({ children, onPress, testID }: { children?: ReactNode; onPress?: () => void; testID?: string }) =>
    createElement('button', { onClick: onPress, 'data-testid': testID }, children),
  ScrollView: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  useWindowDimensions: () => ({ width: 390 }),
  AppState: { addEventListener: () => ({ remove: vi.fn() }) },
  BackHandler: { addEventListener: () => ({ remove: vi.fn() }) },
  Keyboard: { dismiss: vi.fn() },
  Platform: { get OS() { return bridge.platform; } },
  PanResponder: {
    create: (config: Record<string, (...args: any[]) => any>) => {
      bridge.panHandlers = config;
      return { panHandlers: config };
    },
  },
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => createElement('div', { 'data-testid': testID }, children),
  processColor: (value: string) => (value.startsWith('#') ? Number.parseInt(value.slice(1), 16) : null),
  StyleSheet: { absoluteFill: {}, create: (styles: object) => styles, hairlineWidth: 0.5 },
}));
vi.mock('lucide-react-native', () => ({
  ArrowUp: () => null, ChevronDown: () => null, Pencil: () => null, X: () => null,
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 34 }) }));
vi.mock('react-native-svg', () => ({
  default: () => null, Defs: () => null, Ellipse: () => null, LinearGradient: () => null,
  Rect: () => null, Stop: () => null,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('span', { 'data-testid': testID }, children),
}));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/platform/haptics', () => ({
  playHaptic: vi.fn(),
}));
vi.mock('@/device-link/useDeviceLinkActions', () => ({
  useDeviceLinkActions: () => ({ invoke: bridge.invoke }),
}));
vi.mock('@/session/mobileRealtimeAudio', () => ({
  isMobileRealtimeAudioAvailable: () => bridge.realtimeAudioAvailable,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => (options?.seconds ? `${key}:${options.seconds}` : key),
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/theme', async () => {
  const { darkColors } = await import('@/theme/tokens');
  return {
    useThemedStyles: (styles: (colors: typeof darkColors) => object) => styles(darkColors),
    useTheme: () => ({
      mode: 'dark',
      colors: {
        surface: '#121212',
        surfaceElevated: '#1E1E1E',
        textPrimary: '#EDEDED',
        textSecondary: '#BDBDBD',
        textTertiary: '#999999',
        border: 'rgba(56, 56, 56, 0.62)',
        cta: '#EDEDED',
        ctaText: '#121212',
      },
    }),
  };
});
vi.mock('@/voice-call/mobileVoiceCallStore', () => ({
  mobileVoiceCallStore: {
    subscribe: (listener: () => void) => {
      bridge.listeners.add(listener);
      return () => bridge.listeners.delete(listener);
    },
    isActiveOrVisible: () => bridge.callActive,
  },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const cleanups: Array<() => void> = [];

beforeEach(async () => {
  bridge.platform = 'ios';
  bridge.realtimeAudioAvailable = true;
  bridge.panHandlers = null;
  bridge.overlayActionListeners.clear();
  bridge.props = null;
  bridge.callActive = false;
  bridge.announce.mockClear();
  bridge.module = { supported: true, availability: vi.fn(async () => 'ready') };
  const overlayStore = await import('@/session/mobileVoiceOverlayStore');
  overlayStore.__testing.reset();
});

afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.useRealTimers();
});

async function mountHook(options: Partial<ComposerHoldToTalkOptions> = {}) {
  const { useComposerHoldToTalk } = await import('@/session/useComposerHoldToTalk.ios');
  const onAction = vi.fn();
  const state: { current: ComposerHoldToTalk | null } = { current: null };
  function Probe({ attached = true }: { attached?: boolean }) {
    state.current = useComposerHoldToTalk({ enabled: true, onAction, ...options });
    return attached ? state.current.element as never : null;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => { root.render(createElement(Probe)); });
  cleanups.push(() => act(() => root.unmount()));
  return { state, onAction, detach: () => root.render(createElement(Probe, { attached: false })) };
}

function emitOutcome(payload: unknown) {
  act(() => bridge.props!.onOutcome({ nativeEvent: payload }));
}

it('sends, edits and restores recognised words through the page callback', async () => {
  const { onAction } = await mountHook();
  emitOutcome({ kind: 'send', text: '  帮我整理周报  ' });
  emitOutcome({ kind: 'edit', text: '把华东区补上' });
  emitOutcome({ kind: 'interrupted', text: '说到一半' });
  emitOutcome({ kind: 'cancelled' });
  expect(onAction.mock.calls.map(([action]) => action)).toEqual([
    { type: 'send', text: '帮我整理周报' },
    { type: 'edit', text: '把华东区补上' },
    { type: 'restore', text: '说到一半' },
  ]);
});

it('keeps the hold active until its result reaches the composer and releases on cancel and teardown', async () => {
  const events: string[] = [];
  await mountHook({
    onHoldActiveChange: active => events.push(active ? 'hold' : 'release'),
    onAction: action => events.push(action.text),
  });
  const start = () => act(() => bridge.props!.onHoldStart({ nativeEvent: {} }));
  start();
  emitOutcome({ kind: 'edit', text: 'dictated' });
  start();
  emitOutcome({ kind: 'cancelled' });
  start();
  emitOutcome({ kind: 'failed', reason: 'micDenied' });
  start();
  bridge.callActive = true;
  act(() => bridge.listeners.forEach(listener => listener()));
  expect(events).toEqual(['hold', 'dictated', 'release', 'hold', 'release', 'hold', 'release', 'hold', 'release']);
});

it('silently releases an empty recording and still reports actual failures', async () => {
  vi.useFakeTimers();
  const { state, onAction } = await mountHook();
  act(() => bridge.props!.onHoldStart({ nativeEvent: {} }));
  emitOutcome({ kind: 'empty' });
  expect(state.current?.noticeText).toBeNull();
  emitOutcome({ kind: 'failed', reason: 'recognition' });
  expect(state.current?.notice).toBe('failed');
  act(() => bridge.props!.onHoldStart({ nativeEvent: {} }));
  expect(state.current?.notice).toBeNull();
  emitOutcome({ kind: 'failed', reason: 'micDenied' });
  expect(state.current?.notice).toBe('micDenied');
  act(() => { vi.advanceTimersByTime(5000); });
  expect(state.current?.notice).toBeNull();
  expect(onAction).not.toHaveBeenCalled();
});

it('hands the native view the theme, the speech locale and seconds placeholders it can fill in', async () => {
  await mountHook({ enabled: false });
  expect(bridge.props).toMatchObject({
    enabled: false,
    locale: 'zh-CN',
    pointerEvents: 'none',
    strings: {
      releaseToSend: 'composer.holdToTalk.releaseToSend',
      secondsLeft: 'composer.holdToTalk.secondsLeft:{count}',
      tapLimitReached: 'composer.holdToTalk.tapLimitReached:{count}',
    },
    palette: { dark: true, background: 0x121212, text: 0xEDEDED, onAccent: 0x121212 },
  });
});

it('stays hidden on builds without the native module, on unsupported devices and during a voice call', async () => {
  bridge.module = null;
  // reset-modules: the native module is looked up once when the app process loads the composer
  vi.resetModules();
  const legacy = await mountHook();
  expect(legacy.state.current?.available).toBe(false);
  expect(bridge.props).toBeNull();

  bridge.module = { supported: true, availability: vi.fn(async () => 'unsupported') };
  // reset-modules: a fresh app launch on a device without on-device speech, so no cached availability
  vi.resetModules();
  const unsupported = await mountHook();
  expect(unsupported.state.current?.available).toBe(false);
  expect(bridge.props).toBeNull();

  bridge.module = { supported: true, availability: vi.fn(async () => 'needsDownload') };
  // reset-modules: a fresh app launch whose speech model still needs downloading
  vi.resetModules();
  const calling = await mountHook();
  expect(calling.state.current?.available).toBe(true);
  bridge.callActive = true;
  act(() => bridge.listeners.forEach((listener) => listener()));
  expect(calling.state.current?.available).toBe(false);
  expect(calling.state.current?.element).toBeNull();
});

it('hides itself once the device turns out unable to recognise speech, keeping the notice visible', async () => {
  bridge.module = { supported: true, availability: vi.fn(async () => 'needsDownload') };
  // reset-modules: a fresh app launch where the speech model still looked downloadable
  vi.resetModules();
  const { state } = await mountHook();
  expect(state.current?.available).toBe(true);
  emitOutcome({ kind: 'failed', reason: 'unsupported' });
  expect(state.current?.available).toBe(false);
  expect(state.current?.element).toBeNull();
  expect(state.current?.noticeText).toBe('composer.holdToTalk.notice.unsupported');
});

it('only lets the composer take a hold while it is empty, idle and editable', () => {
  const idle = { editable: true, draftEmpty: true, voiceBusy: false, voiceStartPending: false, sending: false };
  expect(canHoldToTalk(idle)).toBe(true);
  expect(canHoldToTalk({ ...idle, draftEmpty: false })).toBe(false);
  expect(canHoldToTalk({ ...idle, voiceBusy: true })).toBe(false);
  expect(canHoldToTalk({ ...idle, voiceStartPending: true })).toBe(false);
  expect(canHoldToTalk({ ...idle, sending: true })).toBe(false);
  expect(canHoldToTalk({ ...idle, editable: false })).toBe(false);
});

it('maps native failures and malformed payloads to safe outcomes', () => {
  expect(parseHoldToTalkOutcome({ kind: 'failed', reason: 'somethingNew' })).toEqual({ kind: 'failed', reason: 'recognition' });
  expect(parseHoldToTalkOutcome({ kind: 'sideways' })).toBeNull();
  expect(parseHoldToTalkOutcome(null)).toBeNull();
  expect(resolveHoldToTalkAction({ kind: 'send', text: '   ' })).toEqual({ type: 'none' });
  expect(resolveHoldToTalkAction({ kind: 'interrupted', text: '' })).toEqual({ type: 'none' });
  expect(resolveHoldToTalkAction({ kind: 'failed', reason: 'unsupported' })).toEqual({ type: 'notice', notice: 'unsupported' });
  expect(resolveHoldToTalkAction({ kind: 'failed', reason: 'micUnavailable' })).toEqual({ type: 'notice', notice: 'failed' });
});

it('listens in the app language, keeping the device region when it speaks the same language', () => {
  expect(resolveHoldToTalkSpeechLocale('zh-Hans-x-lzh', 'zh-Hans-CN')).toBe('zh-CN');
  expect(resolveHoldToTalkSpeechLocale('zh-TW', 'zh-Hant-HK')).toBe('zh-TW');
  expect(resolveHoldToTalkSpeechLocale('en', 'en-GB')).toBe('en-GB');
  expect(resolveHoldToTalkSpeechLocale('en', 'zh-Hans-CN')).toBe('en-US');
  expect(resolveHoldToTalkSpeechLocale('pt-PT', null)).toBe('pt-PT');
});

it.each([undefined, 'hold-1'])('drives one recording per native hold with unavailable on-device speech (session %s)', async sessionId => {
  const updateExternalOverlay = vi.fn();
  const dismissExternalOverlay = vi.fn();
  bridge.module = {
    supported: false,
    externalOverlaySupported: true,
    availability: vi.fn(async () => 'unsupported'),
    updateExternalOverlay,
    dismissExternalOverlay,
  };
  // reset-modules: native capability flags are read once at module load
  vi.resetModules();

  const start = vi.fn(async (overlay: { update: (input: { settled: string; pending: string; level: number; phase: 'preparing' | 'listening' | 'finishing' }) => void }) => {
    overlay.update({ settled: '云端', pending: '识别中', level: 0.6, phase: 'listening' });
    return null;
  });
  let complete!: () => void;
  const finish = vi.fn(() => new Promise<{ kind: 'send'; text: string }>(resolve => {
    complete = () => resolve({ kind: 'send', text: '云端润色后的最终消息' });
  }));
  const cancel = vi.fn();

  const { state, onAction } = await mountHook({
    hybridDriver: { limitSeconds: 180, start, finish, cancel },
  });

  expect(state.current?.available).toBe(true);
  expect(bridge.props).toMatchObject({
    externalEngine: true,
    limitSeconds: 180,
  });

  const hold = () => bridge.props!.onHoldStart({ nativeEvent: { tapMode: false, sessionId } });
  const release = (id?: string) => bridge.props!.onExternalAction({ nativeEvent: { sessionId: id, kind: 'send' } });
  await act(async () => {
    hold();
    hold();
    release('previous');
  });
  expect(start).toHaveBeenCalledTimes(1);
  expect(finish).not.toHaveBeenCalled();
  expect(dismissExternalOverlay).not.toHaveBeenCalled();
  expect(updateExternalOverlay).toHaveBeenCalledWith('云端', '识别中', 0.6, 'listening', sessionId);

  await act(async () => {
    release(sessionId);
    release(sessionId);
  });
  expect(finish).toHaveBeenCalledTimes(1);
  expect(finish).toHaveBeenCalledWith('send');
  expect(dismissExternalOverlay).toHaveBeenCalledExactlyOnceWith(sessionId);
  expect(state.current?.pendingSend).toBe('云端识别中');
  expect(onAction).not.toHaveBeenCalled();
  expect(bridge.props?.enabled).toBe(false);
  await act(async () => { complete(); });
  expect(state.current?.pendingSend).toBeNull();
  expect(dismissExternalOverlay).toHaveBeenCalledTimes(1);
  expect(onAction).toHaveBeenCalledTimes(1);
  expect(onAction).toHaveBeenCalledWith({ type: 'send', text: '云端润色后的最终消息' });
});

it('finishes a detached native hold by session even when the view callback is lost', async () => {
  bridge.module = {
    supported: false,
    externalOverlaySupported: true,
    availability: vi.fn(async () => 'unsupported'),
    updateExternalOverlay: vi.fn(),
    dismissExternalOverlay: vi.fn(),
    addListener: (_name, listener) => {
      bridge.overlayActionListeners.add(listener);
      return { remove: () => bridge.overlayActionListeners.delete(listener) };
    },
  };
  // reset-modules: native capability flags are read once at module load
  vi.resetModules();
  const finish = vi.fn(async () => ({ kind: 'interrupted' as const, text: '草稿' }));
  const { detach, onAction } = await mountHook({
    hybridDriver: { start: async () => null, finish, cancel: vi.fn() },
  });
  const sessionId = 'same-prefix-current';
  const interrupt = (id: string) => bridge.overlayActionListeners.forEach(listener => {
    listener({ sessionId: id, kind: 'interrupted' });
  });
  await act(async () => bridge.props!.onHoldStart({ nativeEvent: { sessionId } }));
  act(detach);
  act(() => interrupt('same-prefix-previous'));
  expect(finish).not.toHaveBeenCalled();
  await act(async () => {
    interrupt(sessionId);
    interrupt(sessionId);
  });
  expect(finish).toHaveBeenCalledExactlyOnceWith('interrupted');
  expect(onAction).toHaveBeenCalledExactlyOnceWith({ type: 'restore', text: '草稿' });
});

it('opens the native iOS tap overlay from the mic button and handles limitReached plus send', async () => {
  const presentExternalTapOverlay = vi.fn(async () => true);
  const updateExternalOverlay = vi.fn();
  const dismissExternalOverlay = vi.fn();
  const addListener = vi.fn((eventName: string, listener: (event: { sessionId?: string; kind?: string }) => void) => {
    if (eventName === 'onOverlayAction') bridge.overlayActionListeners.add(listener);
    return { remove: () => bridge.overlayActionListeners.delete(listener) };
  });
  bridge.module = {
    supported: false,
    externalOverlaySupported: true,
    tapOverlaySupported: true,
    availability: vi.fn(async () => 'unsupported'),
    presentExternalTapOverlay,
    updateExternalOverlay,
    dismissExternalOverlay,
    addListener,
  };
  // reset-modules: native tap overlay flags are read once at module load
  vi.resetModules();

  const start = vi.fn(async (overlay: { update: (input: { settled: string; pending: string; level: number; phase: 'preparing' | 'listening' | 'finishing' }) => void }) => {
    overlay.update({ settled: '点麦语音', pending: '转写中', level: 0.4, phase: 'listening' });
    return null;
  });
  const pauseForLimit = vi.fn(async () => undefined);
  const finish = vi.fn(async () => ({ kind: 'send' as const, text: '点麦语音发送' }));
  const cancel = vi.fn();
  const onHoldStart = vi.fn();

  const { state, onAction } = await mountHook({
    onHoldStart,
    hybridDriver: { limitSeconds: 180, start, pauseForLimit, finish, cancel },
  });

  expect(state.current?.tapOverlayAvailable).toBe(true);
  let opened = false;
  await act(async () => {
    opened = state.current?.openTapOverlay() ?? false;
  });
  expect(opened).toBe(true);
  expect(onHoldStart).toHaveBeenCalledWith({ tapMode: true });
  expect(presentExternalTapOverlay).toHaveBeenCalledTimes(1);
  const sessionId = (presentExternalTapOverlay.mock.calls[0] as unknown[] | undefined)?.[0] as string;
  expect(sessionId).toBeTruthy();
  expect(presentExternalTapOverlay.mock.calls[0]).toHaveLength(4);
  act(() => bridge.overlayActionListeners.forEach(listener => listener({ sessionId, kind: 'minimize' })));
  expect(state.current?.minimized).toBeNull();
  expect(updateExternalOverlay).toHaveBeenCalledWith('点麦语音', '转写中', 0.4, 'listening', sessionId);

  await act(async () => {
    bridge.overlayActionListeners.forEach((listener) => listener({ sessionId, kind: 'limitReached' }));
  });
  expect(pauseForLimit).toHaveBeenCalledTimes(1);
  expect(finish).not.toHaveBeenCalled();

  await act(async () => {
    bridge.overlayActionListeners.forEach((listener) => listener({ sessionId, kind: 'send' }));
  });
  expect(finish).toHaveBeenCalledWith('send');
  expect(dismissExternalOverlay).toHaveBeenCalled();
  expect(onAction).toHaveBeenCalledWith({ type: 'send', text: '点麦语音发送' });
});

it('falls back to the shared RN tap overlay on older iOS binaries without native tapOverlaySupported', async () => {
  bridge.module = {
    supported: true,
    externalOverlaySupported: false,
    tapOverlaySupported: false,
    availability: vi.fn(async () => 'ready'),
  };
  // reset-modules: native capability flags are read once at module load
  vi.resetModules();

  const overlayStore = await import('@/session/mobileVoiceOverlayStore');
  const start = vi.fn(async (overlay: { update: (input: { settled: string; pending: string; level: number; phase: 'preparing' | 'listening' | 'finishing' }) => void }) => {
    overlay.update({ settled: '回退浮层', pending: '', level: 0.3, phase: 'listening' });
    return null;
  });
  const finish = vi.fn(async () => ({ kind: 'edit' as const, text: '回退浮层' }));
  const cancel = vi.fn();

  const { state, onAction } = await mountHook({
    hybridDriver: { limitSeconds: 180, start, finish, cancel },
  });

  await act(async () => {
    expect(state.current?.openTapOverlay()).toBe(true);
  });
  const active = overlayStore.getMobileVoiceOverlaySnapshot();
  expect(active?.tapMode).toBe(true);
  expect(active?.minimizeSupported).toBe(false);
  act(() => overlayStore.chooseMobileVoiceOverlayAction(active!.sessionId, 'minimize'));
  expect(overlayStore.getMobileVoiceOverlaySnapshot()?.sessionId).toBe(active?.sessionId);
  expect(active?.settled).toBe('回退浮层');

  await act(async () => {
    overlayStore.chooseMobileVoiceOverlayAction(active!.sessionId, 'edit');
  });
  expect(finish).toHaveBeenCalledWith('edit');
  expect(onAction).toHaveBeenCalledWith({ type: 'edit', text: '回退浮层' });
  expect(overlayStore.getMobileVoiceOverlaySnapshot()).toBeNull();
});

it('supports Android hold-to-talk, short press focus, zone hit-testing and tap overlay through the shared store', async () => {
  vi.useFakeTimers();
  bridge.platform = 'android';
  // reset-modules: load the platform-agnostic Android hook directly
  vi.resetModules();

  const { useComposerHoldToTalk } = await import('@/session/useComposerHoldToTalk');
  const overlayStore = await import('@/session/mobileVoiceOverlayStore');
  const onAction = vi.fn();
  const onShortPress = vi.fn();
  const start = vi.fn<HoldToTalkHybridDriver['start']>(async (overlay) => {
    overlay.update({ settled: '安卓混合', pending: '中', level: 0.5, phase: 'listening' });
    return null;
  });
  const finish = vi.fn(async (kind: string) => (
    kind === 'cancel'
      ? { kind: 'cancelled' as const }
      : { kind: kind as 'send' | 'edit', text: '安卓混合完成' }
  ));
  const cancel = vi.fn();

  const state: { current: ComposerHoldToTalk | null } = { current: null };
  function AndroidProbe() {
    state.current = useComposerHoldToTalk({
      enabled: true,
      onAction,
      onShortPress,
      hybridDriver: { limitSeconds: 180, start, finish, cancel },
    });
    return state.current.element as never;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => { root.render(createElement(AndroidProbe)); });
  cleanups.push(() => act(() => root.unmount()));

  expect(state.current?.available).toBe(true);
  expect(state.current?.tapOverlayAvailable).toBe(true);

  act(() => {
    bridge.panHandlers!.onPanResponderGrant({ nativeEvent: { pageX: 100, pageY: 700 } });
    vi.advanceTimersByTime(100);
    bridge.panHandlers!.onPanResponderRelease({ nativeEvent: { pageX: 102, pageY: 702 } });
  });
  expect(onShortPress).toHaveBeenCalledTimes(1);
  expect(overlayStore.getMobileVoiceOverlaySnapshot()).toBeNull();

  await act(async () => {
    bridge.panHandlers!.onPanResponderGrant({ nativeEvent: { pageX: 100, pageY: 700 } });
    vi.advanceTimersByTime(300);
  });
  const holdSnapshot = overlayStore.getMobileVoiceOverlaySnapshot();
  expect(holdSnapshot?.tapMode).toBe(false);
  expect(start.mock.calls[0]?.[1]).toBeUndefined();
  expect(holdSnapshot?.settled).toBe('安卓混合');

  overlayStore.setMobileVoiceOverlayZoneRects({
    cancel: { x: 40, y: 600, width: 72, height: 72 },
    edit: { x: 260, y: 600, width: 72, height: 72 },
  });
  await act(async () => {
    bridge.panHandlers!.onPanResponderMove({ nativeEvent: { pageX: 290, pageY: 630 } });
  });
  expect(overlayStore.getMobileVoiceOverlaySnapshot()?.zone).toBe('edit');

  await act(async () => {
    bridge.panHandlers!.onPanResponderRelease({ nativeEvent: { pageX: 290, pageY: 630 } });
  });
  expect(finish).toHaveBeenCalledWith('edit');
  expect(onAction).toHaveBeenCalledWith({ type: 'edit', text: '安卓混合完成' });

  await act(async () => {
    expect(state.current?.openTapOverlay()).toBe(true);
  });
  let resolveSend!: () => void;
  finish.mockImplementationOnce(() => new Promise(resolve => {
    resolveSend = () => resolve({ kind: 'send', text: '安卓混合完成' });
  }));
  const tapSnapshot = overlayStore.getMobileVoiceOverlaySnapshot();
  expect(tapSnapshot?.tapMode).toBe(true);
  const readSound = start.mock.calls[1]?.[1];
  bridge.invoke.mockResolvedValueOnce({ models: [], playInteractionSound: false });
  expect(await readSound?.('selected-host')).toBe(false);
  expect(bridge.invoke).toHaveBeenCalledWith('selected-host', 'device-link:voice:call',
    [{ op: 'get-settings' }], expect.objectContaining({ noResultCache: true }));
  await act(async () => {
    overlayStore.chooseMobileVoiceOverlayAction(tapSnapshot!.sessionId, 'send');
  });
  expect(finish).toHaveBeenCalledWith('send');
  expect(overlayStore.getMobileVoiceOverlaySnapshot()).toBeNull();
  expect(state.current?.pendingSend).toBe('安卓混合中');
  expect(state.current?.openTapOverlay()).toBe(false);
  expect(onAction).toHaveBeenCalledTimes(1);
  await act(async () => { resolveSend(); });
  expect(state.current?.pendingSend).toBeNull();
  expect(onAction).toHaveBeenCalledWith({ type: 'send', text: '安卓混合完成' });
});

it('finishes the original driver even when a parent rerender replaces hybridDriver mid-session', async () => {
  const presentExternalTapOverlay = vi.fn(async () => true);
  const updateExternalOverlay = vi.fn();
  const dismissExternalOverlay = vi.fn();
  const addListener = vi.fn((eventName: string, listener: (event: { sessionId?: string; kind?: string }) => void) => {
    if (eventName === 'onOverlayAction') bridge.overlayActionListeners.add(listener);
    return { remove: () => bridge.overlayActionListeners.delete(listener) };
  });
  bridge.module = {
    supported: false,
    externalOverlaySupported: true,
    tapOverlaySupported: true,
    availability: vi.fn(async () => 'unsupported'),
    presentExternalTapOverlay,
    updateExternalOverlay,
    dismissExternalOverlay,
    addListener,
  };
  // reset-modules: native tap overlay flags are read once at module load
  vi.resetModules();

  const { useComposerHoldToTalk } = await import('@/session/useComposerHoldToTalk.ios');
  const driverA = {
    limitSeconds: 180,
    start: vi.fn(async () => null),
    finish: vi.fn(async () => ({ kind: 'send' as const, text: '来自原驱动的语音' })),
    cancel: vi.fn(),
  };
  const driverB = {
    limitSeconds: 180,
    start: vi.fn(async () => null),
    finish: vi.fn(async () => ({ kind: 'empty' as const })),
    cancel: vi.fn(),
  };
  const onAction = vi.fn();
  const state: { current: ComposerHoldToTalk | null } = { current: null };
  function RerenderProbe({ driver }: { driver: HoldToTalkHybridDriver }) {
    state.current = useComposerHoldToTalk({
      enabled: true,
      onAction,
      hybridDriver: driver,
    });
    return state.current.element as never;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => { root.render(createElement(RerenderProbe, { driver: driverA })); });
  cleanups.push(() => act(() => root.unmount()));

  await act(async () => {
    expect(state.current?.openTapOverlay()).toBe(true);
  });
  const sessionId = (presentExternalTapOverlay.mock.calls[0] as unknown[] | undefined)?.[0] as string;

  await act(async () => { root.render(createElement(RerenderProbe, { driver: driverB })); });

  await act(async () => {
    bridge.overlayActionListeners.forEach((listener) => listener({ sessionId, kind: 'send' }));
  });
  expect(driverA.finish).toHaveBeenCalledWith('send');
  expect(driverB.finish).not.toHaveBeenCalled();
  expect(onAction).toHaveBeenCalledWith({ type: 'send', text: '来自原驱动的语音' });
});

it('buffers early updates until native tap overlay is presented and dismisses on early rate-limit failure', async () => {
  let resolvePresent!: (value: boolean) => void;
  const presentExternalTapOverlay = vi.fn(() => new Promise<boolean>((resolve) => {
    resolvePresent = resolve;
  }));
  const updateExternalOverlay = vi.fn();
  const dismissExternalOverlay = vi.fn();
  const addListener = vi.fn((eventName: string, listener: (event: { sessionId?: string; kind?: string }) => void) => {
    if (eventName === 'onOverlayAction') bridge.overlayActionListeners.add(listener);
    return { remove: () => bridge.overlayActionListeners.delete(listener) };
  });
  bridge.module = {
    supported: false,
    externalOverlaySupported: true,
    tapOverlaySupported: true,
    availability: vi.fn(async () => 'unsupported'),
    presentExternalTapOverlay,
    updateExternalOverlay,
    dismissExternalOverlay,
    addListener,
  };
  // reset-modules: native tap overlay flags are read once at module load
  vi.resetModules();

  let resolveStart!: (value: { kind: 'failed'; reason: 'rateLimited' } | null) => void;
  const start = vi.fn((overlay: { update: (input: { settled: string; pending: string; level: number; phase: 'preparing' | 'listening' | 'finishing' }) => void }) => {
    overlay.update({ settled: '', pending: '', level: 0.35, phase: 'listening' });
    return new Promise<{ kind: 'failed'; reason: 'rateLimited' } | null>((resolve) => {
      resolveStart = resolve;
    });
  });
  const finish = vi.fn(async () => ({ kind: 'cancelled' as const }));
  const cancel = vi.fn();

  const { state } = await mountHook({
    hybridDriver: { limitSeconds: 180, start, finish, cancel },
  });

  await act(async () => {
    expect(state.current?.openTapOverlay()).toBe(true);
    expect(state.current?.openTapOverlay()).toBe(false);
  });
  expect(updateExternalOverlay).not.toHaveBeenCalled();

  await act(async () => {
    resolvePresent(true);
  });
  const sessionId = (presentExternalTapOverlay.mock.calls[0] as unknown[] | undefined)?.[0] as string;
  expect(updateExternalOverlay).toHaveBeenCalledWith('', '', 0.35, 'listening', sessionId);

  await act(async () => {
    resolveStart({ kind: 'failed', reason: 'rateLimited' });
  });
  expect(dismissExternalOverlay).toHaveBeenCalledTimes(1);
  expect(state.current?.notice).toBe('rateLimited');
  expect(state.current?.noticeText).toBe('composer.voice.rateLimited');

  let resolveLatePresent!: (value: boolean) => void;
  presentExternalTapOverlay.mockImplementationOnce(() => new Promise<boolean>((resolve) => {
    resolveLatePresent = resolve;
  }));
  start.mockImplementationOnce(async () => ({ kind: 'failed', reason: 'rateLimited' }));

  await act(async () => {
    expect(state.current?.openTapOverlay()).toBe(true);
  });
  expect(dismissExternalOverlay).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolveLatePresent(true);
  });
  expect(dismissExternalOverlay).toHaveBeenCalledTimes(2);
});

async function mountMinimizableTap(
  platform: 'ios' | 'android',
  options: { fallback?: boolean; renderHost?: boolean; limitSeconds?: number } = {},
) {
  bridge.platform = platform;
  const present = vi.fn(async (_id: string, _limit: number, _strings: object, _palette: object, _elapsed?: number) => true);
  const updateNative = vi.fn();
  const dismissNative = vi.fn();
  if (platform === 'ios') {
    bridge.module = {
      supported: true,
      externalOverlaySupported: true,
      tapOverlaySupported: !options.fallback,
      tapOverlayMinimizeSupported: true,
      availability: vi.fn(async () => 'ready'),
      presentExternalTapOverlay: present,
      updateExternalOverlay: updateNative,
      dismissExternalOverlay: dismissNative,
      addListener: (_name, listener) => {
        bridge.overlayActionListeners.add(listener);
        return { remove: () => { bridge.overlayActionListeners.delete(listener); } };
      },
    };
  }
  // reset-modules: native capability flags are read once at module load
  vi.resetModules();
  const { useComposerHoldToTalk } = platform === 'ios'
    ? await import('@/session/useComposerHoldToTalk.ios')
    : await import('@/session/useComposerHoldToTalk');
  const store = await import('@/session/mobileVoiceOverlayStore');
  const Host = options.renderHost ? (await import('@/session/MobileVoiceOverlayHost')).MobileVoiceOverlayHost : null;
  let sink!: Parameters<HoldToTalkHybridDriver['start']>[0];
  const start = vi.fn(async (output: typeof sink) => {
    sink = output;
    return null;
  });
  const pauseForLimit = vi.fn(async () => {
    sink.update({ settled: 'paused words', pending: '', level: 0, phase: 'listening' });
  });
  const finish = vi.fn<HoldToTalkHybridDriver['finish']>(async kind => {
    if (kind === 'cancel') return { kind: 'cancelled' };
    if (kind === 'send' || kind === 'edit' || kind === 'interrupted') return { kind, text: '保留转写' };
    return { kind: 'empty' };
  });
  const cancel = vi.fn();
  const onAction = vi.fn();
  const onHoldActiveChange = vi.fn();
  const state: { current?: ComposerHoldToTalk } = {};
  function Probe() {
    state.current = useComposerHoldToTalk({
      enabled: true, onAction, onHoldActiveChange,
      hybridDriver: { start, finish, cancel, ...(options.limitSeconds ? { limitSeconds: options.limitSeconds, pauseForLimit } : {}) },
    });
    if (!Host) return state.current.element;
    return createElement(Fragment, null, state.current.element, createElement(Host));
  }
  const element = document.createElement('div');
  const root = createRoot(element);
  cleanups.push(() => act(() => root.unmount()));
  await act(async () => root.render(createElement(Probe)));
  const native = platform === 'ios' && !options.fallback;
  const sessionId = () => native
    ? present.mock.calls.at(-1)![0]
    : store.getMobileVoiceOverlaySnapshot()!.sessionId;
  const minimize = () => {
    const id = sessionId();
    if (native) bridge.overlayActionListeners.forEach(listener => listener({ sessionId: id, kind: 'minimize' }));
    else store.chooseMobileVoiceOverlayAction(id, 'minimize');
  };
  await act(async () => expect(state.current?.openTapOverlay()).toBe(true));
  return { state, sessionId, minimize, start, finish, cancel, onAction, onHoldActiveChange,
    dismissNative, present, updateNative, store, pauseForLimit, get update() { return sink.update; },
    button: (id: string) => element.querySelector<HTMLButtonElement>(`[data-testid="mobileVoiceOverlay.${id}"]`) };
}

it.each(['ios', 'android'] as const)('keeps the %s recording and clock when rapidly reopening the overlay', async platform => {
  vi.useFakeTimers();
  const run = await mountMinimizableTap(platform);
  const startedAt = Date.now();
  const firstId = run.sessionId();
  act(() => vi.advanceTimersByTime(14_250));
  act(run.minimize);

  const frame = { settled: '已定稿', pending: '待定', level: 0.6, phase: 'listening' as const };
  act(() => run.update(frame));
  expect(run.state.current?.minimized).toMatchObject({ startedAtMs: startedAt, settled: frame.settled, pending: frame.pending });
  expect(run.finish).not.toHaveBeenCalled();
  expect(run.cancel).not.toHaveBeenCalled();

  const reopen = run.state.current!.minimized!.expand;
  await act(async () => { reopen(); reopen(); });
  expect(run.start).toHaveBeenCalledTimes(1);
  expect(run.onHoldActiveChange.mock.calls).toEqual([[true]]);
  expect(run.state.current?.minimized).toBeNull();
  if (platform === 'ios') {
    expect(run.present).toHaveBeenCalledTimes(2);
    expect(run.sessionId()).not.toEqual(firstId);
    expect(run.present.mock.calls[1]?.[1]).toEqual(180);
    expect(run.present.mock.calls[1]?.[4]).toEqual(14.25);
    expect(run.updateNative).toHaveBeenLastCalledWith('已定稿', '待定', 0.6, 'listening', run.sessionId());
    expect(run.dismissNative).not.toHaveBeenCalled();
    act(() => bridge.overlayActionListeners.forEach(listener => listener({ sessionId: firstId, kind: 'cancel' })));
  } else {
    expect(run.store.getMobileVoiceOverlaySnapshot()).toMatchObject({ ...frame, startedAt, limitSeconds: 180 });
  }
  expect(run.finish).not.toHaveBeenCalled();

  act(run.minimize);
  await act(async () => { await vi.advanceTimersByTimeAsync(165_749); });
  expect(run.finish).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(run.finish).toHaveBeenCalledExactlyOnceWith('edit');
  expect(run.onAction).toHaveBeenCalledExactlyOnceWith({ type: 'restore', text: '保留转写' });
  expect(run.state.current?.keepCardOpen).toBe(true);
});

it.each([
  ['stop', 'edit', 'restore'],
  ['interrupt', 'interrupted', 'restore'],
  ['edit', 'edit', 'edit'],
  ['cancel', 'cancel', null],
] as const)('finishes a minimized recording with %s exactly once', async (button, kind, type) => {
  const run = await mountMinimizableTap('ios');
  act(run.minimize);
  const action = run.state.current!.minimized![button];
  await act(async () => { action(); action(); });
  expect(run.finish).toHaveBeenCalledExactlyOnceWith(kind);
  if (type) expect(run.onAction).toHaveBeenCalledExactlyOnceWith({ type, text: '保留转写' });
  else expect(run.onAction).not.toHaveBeenCalled();
  expect(run.state.current?.minimized).toBeNull();
  expect(run.state.current?.keepCardOpen).toBe(button === 'stop' || button === 'interrupt');
});

it('dismisses the minimized send immediately and delivers the refined draft when ready', async () => {
  const run = await mountMinimizableTap('android');
  let resolve!: (outcome: Awaited<ReturnType<HoldToTalkHybridDriver['finish']>>) => void;
  run.finish.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  act(run.minimize);
  act(() => run.update({ settled: '实时草稿', pending: '', phase: 'listening', level: 0 }));
  act(() => run.state.current?.minimized?.send());
  expect(run.finish).toHaveBeenCalledExactlyOnceWith('send');
  expect(run.state.current?.minimized).toBeNull();
  expect(run.state.current?.pendingSend).toBe('实时草稿');
  expect(run.onAction).not.toHaveBeenCalled();
  await act(async () => resolve({ kind: 'send', text: '后台润色稿' }));
  expect(run.onAction).toHaveBeenCalledExactlyOnceWith({ type: 'send', text: '后台润色稿' });
  expect(run.state.current?.pendingSend).toBeNull();
});

it('cancels a minimized recording when a voice call makes the composer unavailable', async () => {
  vi.useFakeTimers();
  const run = await mountMinimizableTap('ios');
  act(run.minimize);
  bridge.callActive = true;
  act(() => bridge.listeners.forEach(listener => listener()));
  expect(run.state.current?.minimized).toBeNull();
  expect(run.cancel).toHaveBeenCalledOnce();
  act(() => vi.advanceTimersByTime(180_000));
  expect(run.finish).not.toHaveBeenCalled();
  expect(run.onAction).not.toHaveBeenCalled();
});

it('returns to the minimized composer if a native overlay cannot reopen', async () => {
  const run = await mountMinimizableTap('ios');
  act(run.minimize);
  run.present.mockResolvedValueOnce(false);
  await act(async () => run.state.current?.minimized?.expand());
  expect(run.state.current?.minimized).not.toBeNull();
  expect(run.start).toHaveBeenCalledOnce();
  expect(run.cancel).not.toHaveBeenCalled();
  await act(async () => run.state.current?.minimized?.expand());
  expect(run.state.current?.minimized).toBeNull();
});

async function mountInlineTap(capability: 'native' | 'fallback') {
  bridge.platform = 'ios';
  const present = vi.fn(async () => true);
  const updateNative = vi.fn();
  const dismissNative = vi.fn();
  if (capability === 'native') {
    bridge.module = {
      supported: false,
      externalOverlaySupported: true,
      tapOverlaySupported: true,
      tapOverlayMinimizeSupported: true,
      availability: vi.fn(async () => 'unsupported'),
      presentExternalTapOverlay: present,
      updateExternalOverlay: updateNative,
      dismissExternalOverlay: dismissNative,
      addListener: (_name, listener) => {
        bridge.overlayActionListeners.add(listener);
        return { remove: () => { bridge.overlayActionListeners.delete(listener); } };
      },
    };
  } else {
    bridge.module = {
      supported: true,
      externalOverlaySupported: false,
      tapOverlaySupported: false,
      availability: vi.fn(async () => 'ready'),
    };
  }
  // reset-modules: native capability flags are read once at module load
  vi.resetModules();
  const { useComposerHoldToTalk } = await import('@/session/useComposerHoldToTalk.ios');
  const store = await import('@/session/mobileVoiceOverlayStore');
  let sink!: Parameters<HoldToTalkHybridDriver['start']>[0];
  const start = vi.fn(async (output: typeof sink) => {
    sink = output;
    return null;
  });
  const finish = vi.fn<HoldToTalkHybridDriver['finish']>(async kind => {
    if (kind === 'cancel') return { kind: 'cancelled' };
    if (kind === 'send') return { kind: 'send', text: '第一句。第二句' };
    if (kind === 'edit' || kind === 'interrupted') return { kind, text: '第一句。第二句' };
    return { kind: 'empty' };
  });
  const cancel = vi.fn();
  const onAction = vi.fn();
  const onHoldStart = vi.fn();
  const state: { current?: ComposerHoldToTalk } = {};
  let bottomHeight = 120;
  function Probe() {
    state.current = useComposerHoldToTalk({
      enabled: true, onAction, onHoldStart, hybridDriver: { start, finish, cancel },
    });
    return createElement('div', { 'data-bottom-height': bottomHeight }, state.current.element);
  }
  const root = createRoot(document.createElement('div'));
  cleanups.push(() => act(() => root.unmount()));
  await act(async () => root.render(createElement(Probe)));
  return {
    state, start, finish, cancel, onAction, onHoldStart, present, updateNative, dismissNative, store,
    open: () => act(async () => expect(state.current?.openTapOverlay({ startsMinimized: true })).toBe(true)),
    openOverlay: () => act(async () => expect(state.current?.openTapOverlay({ startsMinimized: false })).toBe(true)),
    update: (frame: Parameters<typeof sink.update>[0]) => act(() => sink.update(frame)),
    rerender: (nextBottomHeight?: number) => act(() => {
      if (nextBottomHeight !== undefined) bottomHeight = nextBottomHeight;
      root.render(createElement(Probe));
    }),
  };
}

it.each(['native', 'fallback'] as const)('starts an iOS session tap recording inline in the composer with the %s overlay capability', async capability => {
  const run = await mountInlineTap(capability);
  await run.open();
  expect(run.onHoldStart).toHaveBeenCalledWith({ tapMode: true });
  expect(run.present).not.toHaveBeenCalled();
  expect(run.dismissNative).not.toHaveBeenCalled();
  expect(run.store.getMobileVoiceOverlaySnapshot()).toBeNull();
  expect(run.state.current?.minimized).toMatchObject({ settled: '', pending: '', expandable: false });
  expect(run.start).toHaveBeenCalledTimes(1);

  await run.update({ settled: '第一句。', pending: '', level: 0.4, phase: 'listening' });
  await run.rerender(208);
  await run.update({ settled: '第一句。第二句', pending: '识别中', level: 0.7, phase: 'listening' });
  expect(run.state.current?.minimized).toMatchObject({ settled: '第一句。第二句', pending: '识别中' });

  await run.rerender(252);
  await act(async () => {
    expect(run.state.current?.openTapOverlay({ startsMinimized: true })).toBe(false);
  });
  expect(run.start).toHaveBeenCalledTimes(1);
  expect(run.finish).not.toHaveBeenCalled();
  expect(run.cancel).not.toHaveBeenCalled();

  await run.update({ settled: '第一句。第二句。第三句', pending: '', level: 0.6, phase: 'listening' });
  expect(run.state.current?.minimized).toMatchObject({ settled: '第一句。第二句。第三句', pending: '' });
  expect(run.start).toHaveBeenCalledTimes(1);
  expect(run.finish).not.toHaveBeenCalled();
  expect(run.cancel).not.toHaveBeenCalled();
});

it.each(['native', 'fallback'] as const)('keeps the overlay for a long press with the %s overlay capability', async capability => {
  const run = await mountInlineTap(capability);
  await run.openOverlay();
  expect(run.start).toHaveBeenCalledTimes(1);
  expect(run.state.current?.minimized).toBeNull();
  if (capability === 'native') {
    expect(run.present).toHaveBeenCalledTimes(1);
    expect(run.store.getMobileVoiceOverlaySnapshot()).toBeNull();
    await run.update({ settled: '长按第一句。', pending: '', level: 0.5, phase: 'listening' });
    expect(run.updateNative).toHaveBeenCalledWith('长按第一句。', '', 0.5, 'listening', expect.any(String));
  } else {
    expect(run.present).not.toHaveBeenCalled();
    expect(run.store.getMobileVoiceOverlaySnapshot()).toMatchObject({ tapMode: true });
  }
});

it('sends two merged inline sentences exactly once', async () => {
  const run = await mountInlineTap('native');
  await run.open();
  await run.update({ settled: '第一句。', pending: '', level: 0.4, phase: 'listening' });
  await run.update({ settled: '第一句。第二句', pending: '', level: 0.6, phase: 'listening' });
  const send = run.state.current!.minimized!.send;
  await act(async () => { send(); send(); });
  expect(run.finish).toHaveBeenCalledExactlyOnceWith('send');
  expect(run.onAction).toHaveBeenCalledExactlyOnceWith({ type: 'send', text: '第一句。第二句' });
  expect(run.state.current?.minimized).toBeNull();
  expect(run.present).not.toHaveBeenCalled();
});

it('edits an inline recording into the composer exactly once', async () => {
  const run = await mountInlineTap('fallback');
  await run.open();
  await run.update({ settled: '第一句。第二句', pending: '', level: 0.5, phase: 'listening' });
  const edit = run.state.current!.minimized!.edit;
  await act(async () => { edit(); edit(); });
  expect(run.finish).toHaveBeenCalledExactlyOnceWith('edit');
  expect(run.onAction).toHaveBeenCalledExactlyOnceWith({ type: 'edit', text: '第一句。第二句' });
  expect(run.store.getMobileVoiceOverlaySnapshot()).toBeNull();
});

it('cancels an inline recording without sending', async () => {
  const run = await mountInlineTap('native');
  await run.open();
  await run.update({ settled: '第一句。第二句', pending: '', level: 0.5, phase: 'listening' });
  const cancelRecording = run.state.current!.minimized!.cancel;
  await act(async () => { cancelRecording(); cancelRecording(); });
  expect(run.finish).toHaveBeenCalledExactlyOnceWith('cancel');
  expect(run.onAction).not.toHaveBeenCalled();
  expect(run.state.current?.minimized).toBeNull();
});

it('keeps the Android tap overlay even when a tap asks to start minimized', async () => {
  bridge.platform = 'android';
  // reset-modules: the platform hook module is selected once at import
  vi.resetModules();
  const { useComposerHoldToTalk } = await import('@/session/useComposerHoldToTalk');
  const store = await import('@/session/mobileVoiceOverlayStore');
  const start = vi.fn(async () => null);
  const finish = vi.fn(async () => ({ kind: 'cancelled' as const }));
  const state: { current?: ComposerHoldToTalk } = {};
  function Probe() {
    state.current = useComposerHoldToTalk({
      enabled: true, onAction: vi.fn(),
      hybridDriver: { start, finish, cancel: vi.fn() },
    });
    return state.current.element;
  }
  const root = createRoot(document.createElement('div'));
  cleanups.push(() => act(() => root.unmount()));
  await act(async () => root.render(createElement(Probe)));
  await act(async () => expect(state.current?.openTapOverlay({ startsMinimized: true })).toBe(true));
  expect(store.getMobileVoiceOverlaySnapshot()).toMatchObject({ tapMode: true });
  expect(state.current?.minimized).toBeNull();
});

it('dismisses only the late native window if recording stops during reopen', async () => {
  const run = await mountMinimizableTap('ios');
  act(run.minimize);
  let resolve!: (value: boolean) => void;
  run.present.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  act(() => run.state.current?.minimized?.expand());
  const reopenId = run.sessionId();
  expect(run.state.current?.minimized).not.toBeNull();

  await act(async () => run.state.current?.minimized?.stop());
  expect(run.finish).toHaveBeenCalledExactlyOnceWith('edit');
  expect(run.dismissNative).not.toHaveBeenCalled();
  await act(async () => resolve(true));
  expect(run.dismissNative).toHaveBeenCalledExactlyOnceWith(reopenId);
  expect(run.state.current?.minimized).toBeNull();
});

it.each(['android', 'ios'] as const)('announces once per %s shared recording even after expanding it', async platform => {
  vi.useFakeTimers();
  const run = await mountMinimizableTap(platform, { fallback: platform === 'ios', renderHost: true });
  const frame = { settled: '', pending: '', level: 0.2, phase: 'listening' as const };
  const listening = 'composer.holdToTalk.listening';
  const initialId = run.sessionId();
  expect(bridge.announce).not.toHaveBeenCalled();
  act(() => run.update(frame));
  expect(bridge.announce.mock.calls).toEqual([[listening]]);
  const minimize = run.button('minimize');
  expect(minimize).not.toBeNull();
  act(() => minimize!.click());
  expect(run.store.getMobileVoiceOverlaySnapshot()).toBeNull();
  expect(run.state.current?.minimized).not.toBeNull();
  act(() => run.update({ ...frame, pending: 'still the first recording' }));
  act(() => run.state.current?.minimized?.expand());
  const restoredId = run.sessionId();
  if (platform === 'android') expect(restoredId).toBe(initialId);
  else expect(restoredId).not.toBe(initialId);
  expect(run.start).toHaveBeenCalledTimes(1);
  expect(run.finish).not.toHaveBeenCalled();
  const firstRunAnnouncements = bridge.announce.mock.calls.slice();
  await act(async () => run.store.chooseMobileVoiceOverlayAction(restoredId, 'cancel'));
  await act(async () => expect(run.state.current?.openTapOverlay()).toBe(true));
  expect(run.start).toHaveBeenCalledTimes(2);
  expect(bridge.announce.mock.calls).toEqual(firstRunAnnouncements);
  act(() => run.update(frame));
  expect(firstRunAnnouncements).toEqual([[listening]]);
  expect(bridge.announce.mock.calls).toEqual([[listening], [listening]]);
});

it('does not route an iOS native recording through the shared announcement', async () => {
  vi.useFakeTimers();
  const run = await mountMinimizableTap('ios', { renderHost: true });
  act(() => run.update({ settled: '', pending: 'native', level: 0.2, phase: 'listening' }));
  expect(run.present).toHaveBeenCalledTimes(1);
  expect(run.store.getMobileVoiceOverlaySnapshot()).toBeNull();
  expect(run.updateNative).toHaveBeenCalledWith('', 'native', 0.2, 'listening', run.sessionId());
  expect(bridge.announce).not.toHaveBeenCalled();
});

it('leaves a failed preparation silent and announces the next recording', async () => {
  vi.useFakeTimers();
  const run = await mountMinimizableTap('android', { renderHost: true });
  await act(async () => run.store.chooseMobileVoiceOverlayAction(run.sessionId(), 'cancel'));
  run.start.mockRejectedValueOnce(new Error('synthetic voice driver failure'));
  await act(async () => expect(run.state.current?.openTapOverlay()).toBe(true));
  expect(run.store.getMobileVoiceOverlaySnapshot()).toBeNull();
  expect(bridge.announce).not.toHaveBeenCalled();
  await act(async () => expect(run.state.current?.openTapOverlay()).toBe(true));
  act(() => run.update({ settled: '', pending: '', level: 0.2, phase: 'listening' }));
  expect(bridge.announce.mock.calls).toEqual([['composer.holdToTalk.listening']]);
});

it.each(['android', 'ios'] as const)('keeps an expired %s preparation silent and announces the next actual listening run', async platform => {
  vi.useFakeTimers();
  const run = await mountMinimizableTap(platform, { fallback: platform === 'ios', renderHost: true, limitSeconds: 2 });
  await act(async () => vi.advanceTimersByTime(2100));
  expect(run.pauseForLimit).toHaveBeenCalledOnce();
  expect(run.store.getMobileVoiceOverlaySnapshot()).toMatchObject({ held: true, phase: 'listening' });
  expect(run.button('text')?.textContent).toBe('paused words');
  const heldAnnouncements = bridge.announce.mock.calls.slice();
  const staleUpdate = run.update;
  await act(async () => run.store.chooseMobileVoiceOverlayAction(run.sessionId(), 'cancel'));
  await act(async () => expect(run.state.current?.openTapOverlay()).toBe(true));
  act(() => staleUpdate({ settled: 'old', pending: '', level: 1, phase: 'listening' }));
  expect(bridge.announce.mock.calls).toEqual(heldAnnouncements);
  act(() => run.update({ settled: '', pending: '', level: 0.2, phase: 'listening' }));
  expect(heldAnnouncements).toEqual([]);
  expect(bridge.announce.mock.calls).toEqual([['composer.holdToTalk.listening']]);
});

it.each(['android', 'ios'] as const)('does not repeat the normal %s listening announcement when its limit is reached', async platform => {
  vi.useFakeTimers();
  const run = await mountMinimizableTap(platform, { fallback: platform === 'ios', renderHost: true, limitSeconds: 2 });
  act(() => run.update({ settled: 'before the limit', pending: '', level: 0.2, phase: 'listening' }));
  await act(async () => vi.advanceTimersByTime(2100));
  expect(run.pauseForLimit).toHaveBeenCalledOnce();
  expect(run.button('text')?.textContent).toBe('paused words');
  expect(bridge.announce.mock.calls).toEqual([['composer.holdToTalk.listening']]);
});

it.each(['android', 'ios'] as const)('silences the stopped %s run when it is expanded before the minimized deadline callback', async platform => {
  vi.useFakeTimers();
  const run = await mountMinimizableTap(platform, { fallback: platform === 'ios', renderHost: true, limitSeconds: 2 });
  const startedAt = run.store.getMobileVoiceOverlaySnapshot()?.startedAt;
  await act(async () => vi.advanceTimersByTime(2100));
  expect(run.store.getMobileVoiceOverlaySnapshot()).toMatchObject({ held: true, phase: 'listening', startedAt });
  expect(bridge.announce).not.toHaveBeenCalled();

  act(() => run.button('minimize')!.click());
  expect(run.state.current?.minimized).not.toBeNull();
  act(() => run.state.current?.minimized?.expand());
  expect(run.start).toHaveBeenCalledTimes(1);
  expect(run.store.getMobileVoiceOverlaySnapshot()).toMatchObject({ held: false, phase: 'listening', startedAt, limitSeconds: 2 });
  expect(bridge.announce).not.toHaveBeenCalled();
});

it.each(['android', 'ios'] as const)('announces the first visible %s listening frame when expanded before the recording deadline', async platform => {
  vi.useFakeTimers();
  const run = await mountMinimizableTap(platform, { fallback: platform === 'ios', renderHost: true, limitSeconds: 2 });
  const startedAt = run.store.getMobileVoiceOverlaySnapshot()?.startedAt;
  act(() => run.button('minimize')!.click());
  act(() => run.update({ settled: 'first words', pending: '', level: 0.2, phase: 'listening' }));
  await act(async () => vi.advanceTimersByTime(650));
  expect(run.state.current?.minimized).not.toBeNull();
  expect(bridge.announce).not.toHaveBeenCalled();

  act(() => run.state.current?.minimized?.expand());
  expect(run.start).toHaveBeenCalledTimes(1);
  expect(run.pauseForLimit).not.toHaveBeenCalled();
  expect(run.store.getMobileVoiceOverlaySnapshot()).toMatchObject({ held: false, phase: 'listening', startedAt, limitSeconds: 2 });
  expect(bridge.announce.mock.calls).toEqual([['composer.holdToTalk.listening']]);
});
