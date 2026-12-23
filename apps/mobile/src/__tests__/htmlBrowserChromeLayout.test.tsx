// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HtmlBrowserChrome as IosHtmlBrowserChrome } from '@/session/HtmlBrowserChrome.ios';
import { HtmlBrowserChrome as FallbackHtmlBrowserChrome } from '@/session/HtmlBrowserChrome';

const viewStyles: Array<Record<string, unknown>> = [];

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const flatten = (style: unknown): Record<string, unknown> =>
    Array.isArray(style)
      ? Object.assign({}, ...style.map(flatten))
      : style && typeof style === 'object'
        ? (style as Record<string, unknown>)
        : {};
  const View = ({ children, style, testID }: { children?: ReactNode; style?: unknown; testID?: string }) => {
    const resolved = flatten(style);
    if (resolved.position === 'absolute') viewStyles.push(resolved);
    return createElement('div', { 'data-testid': testID }, children);
  };
  return {
    View,
    ScrollView: View,
    Pressable: View,
    ActivityIndicator: () => null,
    Alert: { alert: vi.fn() },
    StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
  };
});

vi.mock('@expo/ui', async () => {
  const { createElement } = await import('react');
  return { Host: ({ children }: { children?: ReactNode }) => createElement('div', null, children) };
});

vi.mock('@expo/ui/swift-ui', async () => {
  const { createElement } = await import('react');
  const Box = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    Button: Box,
    Divider: () => null,
    HStack: Box,
    Image: () => null,
    Menu: Box,
    ProgressView: () => null,
    Section: Box,
    Text: Box,
    TextField: () => null,
    useNativeState: (initial: string) => ({ get: () => initial, set: () => {} }),
  };
});

vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  accessibilityLabel: () => ({}),
  autocorrectionDisabled: () => ({}),
  background: () => ({}),
  buttonStyle: () => ({}),
  controlSize: () => ({}),
  disabled: () => ({}),
  font: () => ({}),
  frame: () => ({}),
  glassEffect: () => ({}),
  keyboardType: () => ({}),
  labelStyle: () => ({}),
  lineLimit: () => ({}),
  menuOrder: () => ({}),
  onSubmit: () => ({}),
  padding: () => ({}),
  shapes: { circle: () => ({}), capsule: () => ({}) },
  submitLabel: () => ({}),
  textInputAutocapitalization: () => ({}),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', async () => {
  const { createElement } = await import('react');
  const Box = ({ children }: { children?: ReactNode }) => createElement('span', null, children);
  return { Text: Box, TextInput: Box };
});
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: () => null }));
vi.mock('@/platform/chrome/SystemNavigationBack', () => ({
  SystemNavigationBack: () => null,
  useSystemNavigationBack: () => false,
}));
vi.mock('@/session/DocumentPreviewChrome', () => ({ DocumentPreviewChrome: () => null }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: () => null }));
vi.mock('@/session/useLiquidGlassAvailable', () => ({ useLiquidGlassAvailable: () => true }));
vi.mock('lucide-react-native', () => ({
  ChevronLeft: () => null,
  ChevronRight: () => null,
  CodeXml: () => null,
  Copy: () => null,
  Ellipsis: () => null,
  File: () => null,
  MessageSquarePlus: () => null,
  RotateCw: () => null,
  Share: () => null,
  X: () => null,
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.darkColors, mode: 'dark' }),
    useThemedStyles: (make: (c: typeof tokens.darkColors) => unknown) => make(tokens.darkColors),
  };
});

const baseProps = {
  title: 'arcade.html',
  path: '/repo/arcade.html',
  address: '/repo/arcade.html',
  top: 26,
  bottom: 20,
  left: 12,
  right: 150,
  bottomRight: 12,
  canGoBack: false,
  canGoForward: false,
  source: false,
  loading: false,
  busy: false,
  notice: 'Copied',
  onNavigate: () => true,
  onClose: () => {},
  onBack: () => {},
  onForward: () => {},
  onReload: () => {},
  onShare: () => {},
  onCopyPath: () => {},
  onAddToTask: () => {},
  onToggleSource: () => {},
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  viewStyles.length = 0;
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
});

describe('HtmlBrowserChrome Duo bottom toolbar alignment', () => {
  it('keeps iOS top bar dodging the status region while anchoring the bottom toolbar and notice to bottomRight', () => {
    act(() => {
      root.render(createElement(IosHtmlBrowserChrome, baseProps));
    });
    const topBar = viewStyles.find((style) => style.top === 26);
    const notice = viewStyles.find((style) => style.bottom === 20 + 44 + 8);
    const bottomBar = viewStyles.find((style) => style.bottom === 20);
    expect(topBar).toMatchObject({ left: 12, right: 150 });
    expect(notice).toMatchObject({ left: 12, right: 12 });
    expect(bottomBar).toMatchObject({ left: 12, right: 12, gap: 8 });
  });

  it('falls back to right on iOS when bottomRight is omitted', () => {
    const { bottomRight: _omitted, ...withoutBottomRight } = baseProps;
    act(() => {
      root.render(createElement(IosHtmlBrowserChrome, { ...withoutBottomRight, right: 16 }));
    });
    const bottomBar = viewStyles.find((style) => style.bottom === 20);
    expect(bottomBar).toMatchObject({ left: 12, right: 16 });
  });

  it('uses bottomRight on the non-iOS bottom toolbar', () => {
    act(() => {
      root.render(createElement(FallbackHtmlBrowserChrome, baseProps));
    });
    const topBar = viewStyles.find((style) => style.top === 26);
    const bottomBar = viewStyles.find((style) => style.bottom === 20);
    expect(topBar).toMatchObject({ left: 12, right: 150 });
    expect(bottomBar).toMatchObject({ left: 12, right: 12 });
  });
});
