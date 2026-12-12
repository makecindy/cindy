// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  canHoldToTalk,
  parseHoldToTalkOutcome,
  resolveHoldToTalkAction,
  resolveHoldToTalkSpeechLocale,
} from '@/session/composerHoldToTalk';
import type { ComposerHoldToTalk, ComposerHoldToTalkOptions } from '@/session/useComposerHoldToTalk';

const bridge = vi.hoisted(() => ({
  module: { supported: true, availability: vi.fn(async (_locale: string) => 'ready') } as
    | { supported: boolean; availability: (locale: string) => Promise<string> }
    | null,
  props: null as Record<string, any> | null,
  callActive: false,
  listeners: new Set<() => void>(),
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
  processColor: (value: string) => (value.startsWith('#') ? Number.parseInt(value.slice(1), 16) : null),
  StyleSheet: { absoluteFill: {} },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => (options?.seconds ? `${key}:${options.seconds}` : key),
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/theme', () => ({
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
}));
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

beforeEach(() => {
  bridge.props = null;
  bridge.callActive = false;
  bridge.module = { supported: true, availability: vi.fn(async () => 'ready') };
});

afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.useRealTimers();
});

async function mountHook(options: Partial<ComposerHoldToTalkOptions> = {}) {
  const { useComposerHoldToTalk } = await import('@/session/useComposerHoldToTalk.ios');
  const onAction = vi.fn();
  const state: { current: ComposerHoldToTalk | null } = { current: null };
  function Probe() {
    state.current = useComposerHoldToTalk({ enabled: true, onAction, ...options });
    return state.current.element as never;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => { root.render(createElement(Probe)); });
  cleanups.push(() => act(() => root.unmount()));
  return { state, onAction };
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

it('shows a short notice when nothing was heard and clears it on the next hold', async () => {
  vi.useFakeTimers();
  const { state, onAction } = await mountHook();
  emitOutcome({ kind: 'empty' });
  expect(state.current?.noticeText).toBe('composer.holdToTalk.notice.notHeard');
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
  expect(resolveHoldToTalkAction({ kind: 'send', text: '   ' })).toEqual({ type: 'notice', notice: 'notHeard' });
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
