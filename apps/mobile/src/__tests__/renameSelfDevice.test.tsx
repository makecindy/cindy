// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import RenameSelfDeviceScreen from '../../app/settings/device-name';

type Input = {
  value: string;
  editable: boolean;
  onChangeText(text: string): void;
  onSubmitEditing(event: { nativeEvent: { text: string } }): void;
};
type Action = { disabled: boolean; onPress(): void };
const h = vi.hoisted(() => ({
  os: 'android',
  input: null as unknown as Input,
  save: null as unknown as Action,
  reset: null as unknown as Action,
  current: 'Phone',
  write: vi.fn(),
  back: vi.fn(),
  content: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock('react-native', () => ({
  Platform: { get OS() { return h.os; } },
  StyleSheet: { create: (styles: unknown) => styles },
  Pressable: () => null, View: h.content, ScrollView: h.content,
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: h.content }));
vi.mock('expo-router', () => ({ useNavigation: () => ({}), useRouter: () => ({}) }));
vi.mock('expo-router/react-navigation', () => ({ usePreventRemove: () => {} }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('lucide-react-native', () => ({ X: () => null }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ deviceId: 'self', accountGeneration: 1, apiFetch: h.write }) }));
vi.mock('@/config/env', () => ({ DEVICE_LINK_API_BASE_URL: '' }));
vi.mock('@/components/AppText', () => ({ Text: h.content, TextInput: (input: Input) => { h.input = input; return null; } }));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionGroup: (props: { primaryActions: Action[]; secondaryActions: Action[] }) => {
    h.save = props.primaryActions[0];
    h.reset = props.secondaryActions[0];
    return null;
  },
}));
vi.mock('@/components/mobileInteractionStyles', () => ({ mobileInteractionStyles: {} }));
vi.mock('@/device-link/remoteStatus', () => ({ formatRemoteError: () => 'Failed' }));
vi.mock('@/platform/chrome', () => ({ SimpleStackHeader: () => null, simpleScreenSafeAreaEdges: () => [] }));
vi.mock('@/session/settingsDeviceDirectory', () => ({
  useSettingsDeviceDirectory: () => ({ selfDeviceName: h.current }),
  selfDeviceNameKey: () => 'self', SETTINGS_DEVICE_TIMEOUT_MS: 1000,
  publishSavedSelfDeviceName: (_key: string, name: string) => { h.current = name; },
}));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: h.back }));

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  h.os = 'android';
  h.current = 'Phone';
  h.back.mockReset();
  h.write.mockReset().mockImplementation(async (_, { body }) => ({ name: body.name ?? 'System' }));
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

function edit(text: string) {
  act(() => root.render(<RenameSelfDeviceScreen />));
  act(() => h.input.onChangeText(text));
}
function done(text: string) {
  h.input.onSubmitEditing({ nativeEvent: { text } });
}
const bodies = () => h.write.mock.calls.map(([, options]) => options.body);

it.each([
  ['Phone', '  我的手机  ', '我的手机'],
  ['', '新名称', '新名称'],
  ['上一版', '最终版', '最终版'],
  ['上一版', '  ', null],
  ['上一版', 'Phone', null],
] as const)('uses the Android Done text %s → %s even before the next render', async (previous, text, saved) => {
  edit(previous);
  await act(async () => { h.input.onChangeText(text); done(text); });
  expect(bodies()).toEqual(saved ? [{ name: saved }] : []);
  expect(h.back).toHaveBeenCalledTimes(saved ? 1 : 0);
  if (text === '  ') expect(host.textContent).toContain('settings.deviceNameEditor.emptyError');
});

it('keeps the final Android name available for a retry after a failed write', async () => {
  h.write.mockRejectedValueOnce(new Error('offline'));
  edit('上一版');
  await act(async () => done('最终版'));
  expect(h.input.value).toBe('最终版');
  expect(h.back).not.toHaveBeenCalled();
  await act(async () => h.save.onPress());
  expect(bodies()).toEqual([{ name: '最终版' }, { name: '最终版' }]);
  expect(h.back).toHaveBeenCalledTimes(1);
});

it('starts only one write if Done and Save arrive together', async () => {
  edit('Next');
  await act(async () => { done('Next'); h.save.onPress(); });
  expect(bodies()).toEqual([{ name: 'Next' }]);
});

it('reads an edit before a Save press in the same batch', async () => {
  edit('上一版');
  await act(async () => { h.input.onChangeText('最后一字'); h.save.onPress(); });
  expect(bodies()).toEqual([{ name: '最后一字' }]);
});

it('keeps reset in flight when a queued Done arrives', async () => {
  edit('New');
  await act(async () => { h.reset.onPress(); done('New'); });
  expect(bodies()).toEqual([{ name: null }]);
  expect(h.input.value).toBe('System');
  expect(h.back).not.toHaveBeenCalled();
});

it.each(['android', 'ios'])('keeps explicit save and reset separate on %s', async os => {
  h.os = os;
  edit('New');
  await act(async () => h.reset.onPress());
  expect(h.input.value).toBe('System');
  expect(h.back).not.toHaveBeenCalled();
  act(() => h.input.onChangeText('  New  '));
  await act(async () => h.save.onPress());
  expect(bodies()).toEqual([{ name: null }, { name: 'New' }]);
  expect(h.back).toHaveBeenCalledTimes(1);
});
