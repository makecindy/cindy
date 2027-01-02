// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import BrowserScreen from '../../app/browser';

const state = vi.hoisted(() => ({
  back: vi.fn(), replace: vi.fn(), canGoBack: vi.fn(() => true), alert: vi.fn(),
  dismiss: vi.fn(), platform: 'ios', android: null as null | { initialUrl: string }, input: null as null | { onChangeText: (text: string) => void; onSubmitEditing: () => void },
  browser: null as null | {
    visit: { url: string; snapshotClosed: Promise<void> }; returnToFile: boolean;
    insets: { top: number; bottom: number; left: number; right: number }; onReturn: () => void;
  },
}));
vi.mock('expo-router', () => ({ useRouter: () => state }));
vi.mock('lucide-react-native', () => ({ Globe: () => null, X: () => null }));
vi.mock('react-native', () => ({
  View: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, testID, onPress, disabled }: {
    children: React.ReactNode; testID: string; onPress: () => void; disabled?: boolean;
  }) => <button data-testid={testID} onClick={onPress} disabled={disabled}>{children}</button>,
  Platform: { get OS() { return state.platform; } },
  Alert: { alert: state.alert }, Keyboard: { dismiss: state.dismiss },
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 30, bottom: 20, left: 8, right: 4 }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), iconSize: { xl: 24 }, spacing: { sm: 8, md: 12 } }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  TextInput: (props: NonNullable<typeof state.input>) => { state.input = props; return null; },
}));
vi.mock('@/session/HtmlWebsiteBrowser', () => ({
  HtmlWebsiteBrowser: (props: NonNullable<typeof state.browser>) => { state.browser = props; return null; },
}));
vi.mock('@/session/AndroidStandaloneBrowser', () => ({
  AndroidStandaloneBrowser: (props: NonNullable<typeof state.android>) => { state.android = props; return null; },
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let container: HTMLDivElement;
function mount() {
  container = document.createElement('div');
  root = createRoot(container);
  act(() => root!.render(<BrowserScreen />));
}
const button = (name: string) => container.querySelector<HTMLButtonElement>(`[data-testid="mobileBrowser.${name}"]`)!;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  state.input = null;
  state.browser = null;
  state.android = null;
  state.platform = 'ios';
  vi.clearAllMocks();
  state.canGoBack.mockReturnValue(true);
});

it('does not open a webpage until the user submits a valid address', async () => {
  mount();
  expect(button('open').disabled).toBe(true);
  expect(state.browser).toBeNull();
  act(() => state.input!.onChangeText('file:///example.html'));
  act(() => state.input!.onSubmitEditing());
  expect(state.alert).toHaveBeenCalledWith('files.preview.browserInvalidAddress');
  expect(state.browser).toBeNull();
  act(() => state.input!.onChangeText('example.org/help'));
  act(() => button('open').click());
  expect(state.browser).toMatchObject({
    visit: { url: 'https://example.org/help' }, returnToFile: false,
    insets: { top: 82, bottom: 72, left: 8, right: 4 },
  });
  await expect(state.browser!.visit.snapshotClosed).resolves.toBeUndefined();
  expect(state.dismiss).toHaveBeenCalledOnce();
  act(() => state.browser!.onReturn());
  expect(state.back).toHaveBeenCalledOnce();
});

it('returns to home when opened without a previous route', () => {
  state.canGoBack.mockReturnValue(false);
  mount();
  act(() => button('close').click());
  expect(state.replace).toHaveBeenCalledWith('/');
  expect(state.browser).toBeNull();
});

it('never mounts the preview WebView as the Android standalone browser', () => {
  state.platform = 'android';
  mount();
  expect(state.android).toBeNull();
  act(() => state.input!.onChangeText('example.org/private'));
  act(() => button('open').click());
  expect(state.android).toMatchObject({ initialUrl: 'https://example.org/private' });
  expect(state.browser).toBeNull();
});
