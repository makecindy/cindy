// @vitest-environment jsdom
import type { PropsWithChildren } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import HandheldSettingsScreen from '../../app/settings/handheld';
import { hydrateHandheldSettings, resetHandheldVoiceKeyForTests } from '@/handheld/handheldMode';

const device = vi.hoisted(() => ({
  available: true,
  getDisplays: vi.fn(() => [{ isDefault: true }]),
  getGamepads: vi.fn((): string[] => []),
  addListener: () => ({ remove: () => {} }),
  setCapturing: vi.fn(async () => {}),
}));
const app = vi.hoisted(() => ({
  platform: { OS: 'android' }, focused: true, currentState: 'active',
  events: new Set<{ event: string; run: (state?: string) => void }>(),
  save: vi.fn(async () => {}),
}));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: (name: string) => name === 'CindyHandheld' ? device : null }));
vi.mock('expo-router', () => ({ useIsFocused: () => app.focused, useRouter: () => ({}) }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => JSON.stringify({ enabled: true, useSecondaryDisplay: false }), setItem: app.save },
}));
vi.mock('react-native', () => {
  const box = ({ children, onPress, testID }: PropsWithChildren<{ onPress?: () => void; testID?: string }>) =>
    <div onClick={onPress} data-testid={testID}>{children}</div>;
  return {
    Platform: app.platform, View: box, ScrollView: box, Pressable: box, StyleSheet: { create: (v: unknown) => v },
    AppState: {
      get currentState() { return app.currentState; },
      addEventListener(event: string, run: (state?: string) => void) {
        const listener = { event, run };
        app.events.add(listener);
        return { remove: () => app.events.delete(listener) };
      },
    },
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
  SimpleStackHeader: () => null, simpleScrollInsetProps: {}, simpleScrollScreenSafeAreaEdges: () => [],
  NativeSwitch: ({ testID, value }: { testID: string; value: boolean }) =>
    <input type="checkbox" data-testid={testID} readOnly checked={value} />,
}));

function translate(key: string) { return key; }
function emit(event: string, state?: string) {
  if (state) app.currentState = state;
  act(() => { for (const listener of app.events) if (listener.event === event) listener.run(state); });
}
function dock() {
  device.getDisplays.mockReturnValue([{ isDefault: true }, { isDefault: false }]);
  device.getGamepads.mockReturnValue(['Dock controller']);
}
const toggle = 'settings.handheld.display.toggle';

beforeEach(async () => {
  vi.clearAllMocks();
  resetHandheldVoiceKeyForTests();
  app.platform.OS = 'android';
  app.focused = true;
  app.currentState = 'active';
  device.available = true;
  device.getDisplays.mockReturnValue([{ isDefault: true }]);
  device.getGamepads.mockReturnValue([]);
  await hydrateHandheldSettings();
});
afterEach(() => {
  cleanup();
  expect(app.events.size).toBe(0);
});

it('reveals the dock when a tablet window regains focus without a foreground transition', () => {
  const page = render(<HandheldSettingsScreen />);
  const screen = page.getByTestId('settings.handheld.screen');
  expect(page.getByText('settings.handheld.display.single')).toBeTruthy();
  emit('blur');
  dock();
  emit('focus');
  expect(page.queryByTestId(toggle)).toMatchObject({ checked: false });
  expect(page.getByText('Dock controller')).toBeTruthy();
  expect(page.getByTestId('settings.handheld.screen')).toBe(screen);
  expect(app.save).not.toHaveBeenCalled();
  expect(device.setCapturing).not.toHaveBeenCalled();
});

it('removes a disconnected monitor and gamepad on resume without changing preferences', () => {
  dock();
  const page = render(<HandheldSettingsScreen />);
  expect(page.getByTestId(toggle)).toBeTruthy();
  emit('change', 'background');
  device.getDisplays.mockReturnValue([{ isDefault: true }]);
  device.getGamepads.mockReturnValue([]);
  emit('focus');
  expect(device.getGamepads).toHaveBeenCalledTimes(1);
  emit('change', 'active');
  expect(page.queryByTestId(toggle)).toBeNull();
  expect(page.getByText('settings.handheld.controls.noGamepad')).toBeTruthy();
  expect(app.save).not.toHaveBeenCalled();
});

it('ignores app events behind another route, then reads current hardware on return', () => {
  const page = render(<HandheldSettingsScreen />);
  app.focused = false;
  page.rerender(<HandheldSettingsScreen />);
  dock();
  emit('focus');
  emit('change', 'active');
  expect(device.getGamepads).toHaveBeenCalledTimes(1);
  app.focused = true;
  page.rerender(<HandheldSettingsScreen />);
  expect(page.queryByText('Dock controller')).not.toBeNull();
  expect(device.getGamepads).toHaveBeenCalledTimes(2);
});

it('checks for a display connected while handheld mode was off', () => {
  const page = render(<HandheldSettingsScreen />);
  fireEvent.click(page.getByTestId('settings.handheld.toggleRow'));
  dock();
  fireEvent.click(page.getByTestId('settings.handheld.toggleRow'));
  expect(page.queryByTestId(toggle)).toMatchObject({ checked: false });
});

it('keeps the single-screen Android controls usable without native reads on unrelated rerenders', () => {
  const page = render(<HandheldSettingsScreen />);
  page.rerender(<HandheldSettingsScreen />);
  expect(page.queryByTestId(toggle)).toBeNull();
  expect(device.getGamepads).toHaveBeenCalledTimes(1);
  fireEvent.click(page.getByTestId('settings.handheld.voiceKey.Y'));
  expect(page.getByTestId('settings.handheld.voiceKey.capture').textContent).toContain('Y');
});

it.each(['ios', 'android'])('does not query or subscribe to unsupported %s hardware', os => {
  app.platform.OS = os;
  device.available = os === 'ios';
  dock();
  const page = render(<HandheldSettingsScreen />);
  emit('focus');
  emit('change', 'active');
  expect(page.queryByTestId(toggle)).toBeNull();
  expect(device.getDisplays).not.toHaveBeenCalled();
  expect(device.getGamepads).not.toHaveBeenCalled();
  expect(app.events.size).toBe(0);
});
