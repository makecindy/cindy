// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RemoteDesktopToolbar } from '@/remote-desktop/RemoteDesktopChrome';

const fixture = vi.hoisted(() => ({ os: 'android', actions: vi.fn() }));
vi.mock('react-native', () => ({
  Platform: { get OS() { return fixture.os; } },
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => <div data-testid={testID}>{children}</div>,
  Pressable: () => null,
  ScrollView: ({ children, testID, style, contentContainerStyle }: {
    children?: ReactNode; testID?: string; style?: unknown; contentContainerStyle?: unknown;
  }) => <div data-scroll="vertical" data-style={JSON.stringify(style)} data-content-style={JSON.stringify(contentContainerStyle)} data-testid={testID}>{children}</div>,
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('@/remote-desktop/RemoteDesktopActionButton', () => ({
  RemoteDesktopActionButton: ({ children, onPress, testID, disabled, style }: {
    children: ReactNode; onPress(): void; testID: string; disabled?: boolean; style(state: { pressed: boolean }): unknown;
  }) => <button data-testid={testID} disabled={disabled} onClick={onPress} data-style={JSON.stringify(style({ pressed: false }))}>{children}</button>,
}));
vi.mock('@/remote-desktop/RemoteDesktopPanelButton', () => ({ RemoteDesktopPanelButton: () => null }));
vi.mock('@/remote-desktop/geometry', () => ({ ANDROID_SIDE_TOOLBAR_WIDTH: 60 }));
vi.mock('@/remote-desktop/RemoteDesktopIcons', () => Object.fromEntries(
  ['AllWindowsIcon', 'ShowDesktopIcon', 'WorkspaceLeftIcon', 'WorkspaceRightIcon', 'OmarchyMenuIcon'].map(name => [name, () => null]),
));
vi.mock('lucide-react-native', () => ({ Keyboard: () => null, SlidersHorizontal: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('@/theme', () => ({
  iconSize: {}, iconStroke: {}, fontWeight: {}, lineHeight: {}, radius: {}, spacing: { xs: 4 }, typeScale: {},
  useTheme: () => ({ colors: {} }), useThemedStyles: (make: (colors: object) => unknown) => make({}),
}));
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  fixture.os = 'android';
  fixture.actions.mockClear();
  host = document.createElement('div'); document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });
function render(landscape: boolean) {
  act(() => root.render(<RemoteDesktopToolbar landscape={landscape} canControl keyboard={false} operations={false}
    onWindows={() => fixture.actions('windows')} onDesktop={() => fixture.actions('desktop')}
    onKeyboard={() => fixture.actions('keyboard')} onOperations={() => fixture.actions('operations')}
    onWorkspaceLeft={() => fixture.actions('left')} onWorkspaceRight={() => fixture.actions('right')}
    onOmarchyMenu={() => fixture.actions('menu')} />));
}
const toolbar = () => host.querySelector('[data-testid="remoteDesktop.toolbar"]')!;
const action = (name: string) => host.querySelector<HTMLButtonElement>(`[data-testid="remoteDesktop.${name}"]`)!;
it('makes all five Android landscape actions vertically scrollable when the viewport is shorter than their minimum heights', () => {
  render(true);
  const buttons = [...toolbar().querySelectorAll('button')];
  expect(buttons).toHaveLength(5);
  expect(buttons.map(button => JSON.parse(button.getAttribute('data-style')!)[0].minHeight)).toEqual([56, 56, 56, 56, 56]);
  expect(toolbar().getAttribute('data-scroll')).toBe('vertical');
  expect(JSON.parse(toolbar().getAttribute('data-style')!).flex).toBe(1);
  const content = JSON.parse(toolbar().getAttribute('data-content-style')!);
  expect(content.at(-1)).toEqual({ flex: 0, flexGrow: 1, flexShrink: 0 });
  act(() => {
    (toolbar() as HTMLElement).scrollTop = 32;
    toolbar().dispatchEvent(new Event('scroll', { bubbles: true }));
  });
  expect(fixture.actions.mock.calls).toEqual([]);
  act(() => action('workspaceLeft').click());
  expect(fixture.actions.mock.calls).toEqual([['left']]);
});
it('keeps the Android portrait toolbar horizontal and preserves actions when returning to landscape', () => {
  render(false);
  expect(toolbar().getAttribute('data-scroll')).toBeNull();
  act(() => action('operations').click());
  render(true);
  act(() => action('keyboard').click());
  expect(fixture.actions.mock.calls).toEqual([['operations'], ['keyboard']]);
});
it('leaves non-Android toolbar presentation and actions unchanged', () => {
  fixture.os = 'web';
  render(true);
  expect(toolbar().getAttribute('data-scroll')).toBeNull();
  act(() => action('omarchyMenu').click());
  expect(fixture.actions.mock.calls).toEqual([['menu']]);
});
