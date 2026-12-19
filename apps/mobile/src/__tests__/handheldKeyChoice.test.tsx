// @vitest-environment jsdom
import type { PropsWithChildren } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import HandheldSettingsScreen from '../../app/settings/handheld';
import { getHandheldSettingsSnapshot, hydrateHandheldSettings, resetHandheldVoiceKeyForTests } from '@/handheld/handheldMode';

type Key = { keyCode: number; name: string };
const device = vi.hoisted(() => ({
  available: true, getDisplays: () => [], getGamepads: () => [],
  listener: null as null | ((event: Key) => void),
  addListener(_event: string, listener: (event: Key) => void) {
    device.listener = listener;
    return { remove: () => { device.listener = null; } };
  },
  setCapturing: vi.fn(async (_active: boolean) => {}),
  save: vi.fn(async (_key: string, _value: string) => {}),
}));

vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: (name: string) => name === 'CindyHandheld' ? device : null }));
vi.mock('expo-router', () => ({ useRouter: () => ({}), useIsFocused: () => true }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => JSON.stringify({ enabled: true }), setItem: device.save },
}));
vi.mock('react-native', () => {
  const box = ({ children, onPress, testID, accessibilityState }: PropsWithChildren<{
    onPress?(): void; testID?: string; accessibilityState?: { checked?: boolean };
  }>) => <div onClick={onPress} data-testid={testID} aria-checked={accessibilityState?.checked}>{children}</div>;
  return {
    Platform: { OS: 'android' }, View: box, ScrollView: box, Pressable: box, StyleSheet: { create: (v: unknown) => v },
    AppState: { addEventListener: () => ({ remove() {} }) },
  };
});
vi.mock('react-native-safe-area-context', async () => ({ SafeAreaView: (await import('react-native')).View }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));
vi.mock('lucide-react-native', () => ({ Check: () => null }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: PropsWithChildren) => <span>{children}</span> }));
vi.mock('@/session/listDisclosureTransition', async () => ({ DisclosureItem: (await import('react-native')).View }));
vi.mock('@/theme/ThemeProvider', () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));
vi.mock('@/platform/chrome', () => ({
  SimpleStackHeader: () => null, NativeSwitch: () => null, simpleScrollInsetProps: {}, simpleScrollScreenSafeAreaEdges: () => [],
}));

function translate(key: string) { return key; }
function captureA() { device.listener?.({ keyCode: 96, name: 'KEYCODE_BUTTON_A' }); }
const prefix = 'settings.handheld.voiceKey.';
const current = () => getHandheldSettingsSnapshot().settings.voiceKeyCode;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  resetHandheldVoiceKeyForTests();
  await hydrateHandheldSettings();
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('stops listening when a preset is chosen and ignores an already queued capture', async () => {
  const page = render(<HandheldSettingsScreen />);
  const capture = page.getByTestId(prefix + 'capture');
  fireEvent.click(capture);
  const y = page.getByTestId(prefix + 'Y');
  fireEvent.click(y);
  await act(async () => captureA());

  expect(current()).toBe(100);
  expect(device.setCapturing.mock.calls).toEqual([[true], [false]]);
  expect(y.getAttribute('aria-checked')).toBe('true');
  expect(capture.textContent).toContain('Y');
  expect(device.save).toHaveBeenCalledOnce();
  expect(JSON.parse(device.save.mock.calls[0]![1]).voiceKeyCode).toBe(100);
});

it.each(['cancel', 'timeout', 'disable'])('does not save a late choice after %s', end => {
  const page = render(<HandheldSettingsScreen />);
  const capture = page.getByTestId(prefix + 'capture');
  fireEvent.click(capture);
  if (end === 'timeout') act(() => vi.advanceTimersByTime(10_000));
  else fireEvent.click(end === 'disable' ? page.getByTestId('settings.handheld.toggleRow') : capture);
  act(captureA);
  expect(current()).toBe(99);
});

it('still accepts the next deliberate capture after cancelling', () => {
  const page = render(<HandheldSettingsScreen />);
  const capture = page.getByTestId(prefix + 'capture');
  fireEvent.click(capture);
  fireEvent.click(capture);
  fireEvent.click(capture);
  act(captureA);
  expect(current()).toBe(96);
  expect(capture.textContent).toContain('A');
});

it('ignores a previous start failure during a new key choice', async () => {
  const previous = Promise.withResolvers<void>();
  device.setCapturing.mockReturnValueOnce(previous.promise);
  const page = render(<HandheldSettingsScreen />);
  const capture = page.getByTestId(prefix + 'capture');
  fireEvent.click(capture);
  fireEvent.click(capture);
  fireEvent.click(capture);
  await act(async () => previous.reject(new Error('not available')));
  expect(capture.textContent).toContain(prefix + 'capturing');
  act(captureA);
  expect(current()).toBe(96);
});
