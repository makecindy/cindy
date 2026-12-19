// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { AndroidStandaloneBrowser } from '@/session/AndroidStandaloneBrowser';

const state = vi.hoisted(() => ({
  owner: { accountKey: 'realm-old', generation: 1, switching: false },
  watchers: new Set<() => void>(),
  scopes: [] as string[],
  chrome: null as { address: string } | null,
}));
vi.mock('react-native', () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children }: { children: ReactNode }) => <button>{children}</button>,
  Platform: { OS: 'android' }, Alert: { alert: vi.fn() }, Share: { share: vi.fn() },
  StyleSheet: { create: (value: unknown) => value, absoluteFill: {} },
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => ({}),
  requireNativeViewManager: () => ({ accountScope }: { accountScope: string }) => {
    state.scopes.push(accountScope);
    return <div data-testid="native-browser" />;
  },
}));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => state.owner,
  subscribeMobileAuthOwner: (listener: () => void) => { state.watchers.add(listener); return () => state.watchers.delete(listener); },
}));
vi.mock('@/session/useHtmlBrowserViewport', () => ({ useHtmlBrowserViewport: () => ({}) }));
vi.mock('@/session/HtmlBrowserChrome', () => ({
  HtmlBrowserChrome: ({ address }: { address: string }) => { state.chrome = { address }; return <span>{address}</span>; },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let element: HTMLDivElement;
function mount() {
  element = document.createElement('div');
  root = createRoot(element);
  act(() => root!.render(<AndroidStandaloneBrowser initialUrl="https://example.org/previous-account"
    insets={{ top: 0, bottom: 0, left: 0, right: 0 }} chrome={{ top: 0, bottom: 0, left: 0, right: 0, onClose: vi.fn() }} />));
}
function owner(next: typeof state.owner) {
  act(() => { state.owner = next; state.watchers.forEach(fn => fn()); });
}
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  state.owner = { accountKey: 'realm-old', generation: 1, switching: false };
  state.scopes = [];
  state.chrome = null;
});

it('uses a non-plaintext deterministic account scope', () => {
  mount();
  expect(state.scopes).toHaveLength(1);
  expect(state.scopes[0]).toMatch(/^[a-f0-9]{64}$/);
  expect(state.scopes[0]).not.toContain('realm-old');
  expect(element.querySelector('[data-testid="native-browser"]')).not.toBeNull();
});

it('unmounts and hides the previous address on switch and does not reopen it for another account', () => {
  mount();
  expect(element.textContent).toContain('previous-account');
  owner({ accountKey: '', generation: 2, switching: true });
  expect(element.querySelector('[data-testid="native-browser"]')).toBeNull();
  expect(element.textContent).not.toContain('previous-account');
  owner({ accountKey: 'realm-new', generation: 3, switching: false });
  expect(element.querySelector('[data-testid="native-browser"]')).toBeNull();
  expect(state.scopes).toHaveLength(1);
});
