// @vitest-environment jsdom
import { act, useImperativeHandle, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QuoteCapsule } from '@/session/QuoteCapsule';

const native = vi.hoisted(() => ({
  platform: { OS: 'android' },
  size: { width: 920, height: 300 },
  anchor: { x: 520, y: 268, width: 68, height: 28 },
  onRequestClose: null as (() => void) | null,
}));
vi.mock('react-native', () => ({
  Platform: native.platform,
  useWindowDimensions: () => native.size,
  View: ({ children, style, testID }: { children: ReactNode; style?: unknown; testID?: string }) => (
    <div data-testid={testID} data-layout={JSON.stringify(Object.assign({}, ...[style].flat(Infinity).filter(Boolean)))}>{children}</div>
  ),
  Pressable: ({ children, onPress, ref, testID }: any) => {
    useImperativeHandle(ref, () => ({
      measureInWindow: (fn: (x: number, y: number, width: number, height: number) => void) => {
        const { x, y, width, height } = native.anchor;
        fn(x, y, width, height);
      },
    }), []);
    return <div data-testid={testID} onClick={onPress}>{children}</div>;
  },
  ScrollView: ({ children }: { children: ReactNode }) => <div data-scrollable>{children}</div>,
  Modal: ({ children, onRequestClose }: { children: ReactNode; onRequestClose(): void }) => {
    native.onRequestClose = onRequestClose;
    return <div role="dialog">{children}</div>;
  },
}));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('@/components/FileTypeIcon', () => ({ FileTypeIcon: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('lucide-react-native', () => ({ MessageSquareQuote: () => null, X: () => null }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (styles: (colors: typeof tokens.lightColors) => unknown) => styles(tokens.lightColors) };
});

let root: Root;
let container: HTMLDivElement;
const quotes = Array.from({ length: 12 }, (_, i) => ({ text: 'Example ' + (i + 1) }));
const show = (variant: 'composer' | 'bubble' = 'composer') =>
  act(() => root.render(<QuoteCapsule quotes={quotes} variant={variant} />));
const card = () => container.querySelector<HTMLElement>('[data-testid="quoteCapsule.preview"]')!;
const layout = () => JSON.parse(card().dataset.layout!);
const open = () => act(() => container.querySelector<HTMLElement>('[data-testid="quoteCapsule.pill"]')!.click());

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.platform.OS = 'android';
  native.size = { width: 920, height: 300 };
  native.anchor = { x: 520, y: 268, width: 68, height: 28 };
  native.onRequestClose = null;
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

it('keeps the entire scrollable quote preview in a short Android landscape window', () => {
  show();
  open();
  expect(layout()).toMatchObject({ top: 28, maxHeight: 256 });
  expect(card().querySelector('[data-scrollable]')?.textContent).toContain('Example 12');
  expect(layout().top + layout().maxHeight).toBeLessThanOrEqual(native.size.height - 16);
});

it('keeps an already open Android bubble preview reachable after the window becomes even shorter', () => {
  native.size = { width: 1100, height: 760 };
  show('bubble');
  open();
  const original = card();
  expect(layout()).toMatchObject({ top: 304, maxHeight: 256 });
  native.size = { width: 860, height: 220 };
  show('bubble');
  expect(card()).toBe(original);
  const resized = layout();
  expect(resized.maxHeight).toBe(188);
  expect(resized.top ?? resized.bottom).toBe(16);
  expect((resized.top ?? resized.bottom) + resized.maxHeight).toBeLessThanOrEqual(native.size.height - 16);
  expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  act(() => native.onRequestClose!());
  expect(container.querySelector('[role="dialog"]')).toBeNull();
});

it.each(['android', 'ios'])('keeps normal %s portrait anchors and dismissal unchanged', (platform) => {
  native.platform.OS = platform;
  native.size = { width: 390, height: 844 };
  native.anchor = { x: 30, y: 736, width: 68, height: 28 };
  show();
  open();
  expect(layout()).toMatchObject({ bottom: 116, left: 30, maxHeight: 256 });
  act(() => container.querySelector<HTMLElement>('[data-testid="quoteCapsule.previewBackdrop"]')!.click());
  expect(container.querySelector('[role="dialog"]')).toBeNull();
});
