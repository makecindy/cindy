// @vitest-environment jsdom
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QuoteCapsule } from '@/session/QuoteCapsule';

const viewport = vi.hoisted(() => ({
  width: 420, height: 246, x: 24, y: 190, capsuleWidth: 136, capsuleHeight: 32,
}));

vi.mock('react-native', async () => {
  const { createElement, forwardRef, useImperativeHandle } = await import('react');
  type ViewProps = { testID?: string; onPress?: () => void; style?: React.CSSProperties | React.CSSProperties[]; children?: React.ReactNode };
  function View({ testID, style, children }: ViewProps) {
    return createElement('div', { 'data-testid': testID, style: Array.isArray(style) ? Object.assign({}, ...style) : style }, children);
  }
  return {
    View,
    ScrollView: ({ children }: ViewProps) => children,
    Modal: ({ children }: ViewProps) => children,
    Pressable: forwardRef(function TestPressable({ testID, onPress, children }: ViewProps, ref) {
      useImperativeHandle(ref, () => ({
        measureInWindow: (callback: (x: number, y: number, width: number, height: number) => void) =>
          callback(viewport.x, viewport.y, viewport.capsuleWidth, viewport.capsuleHeight),
      }));
      return createElement('div', { 'data-testid': testID, onClick: onPress }, children);
    }),
    useWindowDimensions: () => ({ width: viewport.width, height: viewport.height }),
  };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('lucide-react-native', () => ({ MessageSquareQuote: () => null, X: () => null }));
vi.mock('@/components/FileTypeIcon', () => ({ FileTypeIcon: () => null }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: React.PropsWithChildren) => children }));
vi.mock('@cindy/maker-shared/chat-quotes', () => ({ quoteSourceDisplayLabel: () => '' }));
vi.mock('@/theme', () => ({
  fontWeight: { medium: '500' },
  iconSize: { sm: 16, xs: 12 },
  iconStroke: { regular: 2 },
  lineHeight: { caption: 18 },
  quotePreview: { minReadableHeight: 60 },
  radius: { container: 12, pill: 9999 },
  spacing: { xs: 4, sm: 8, md: 12, lg: 16 },
  typeScale: { footnote: 13, caption: 12 },
  useTheme: () => ({ colors: {} }),
  useThemedStyles: (factory: (colors: object) => unknown) => factory({}),
}));

let host: HTMLDivElement;
let root: Root;

function findByTestId(id: string) {
  return host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
}

function getByTestId(id: string) {
  const elements = host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`);
  expect(elements, id).toHaveLength(1);
  return elements[0]!;
}

function click(id: string) {
  React.act(() => getByTestId(id).click());
}

const open = (variant: 'bubble' | 'composer' = 'composer') => {
  const props = { variant, quotes: [{ text: 'A quoted example' }] };
  const rerender = () => React.act(() => root.render(<QuoteCapsule {...props} />));
  rerender();
  click('quoteCapsule.pill');
  return {
    preview: getByTestId('quoteCapsule.preview'),
    rerender,
  };
};

describe('quote capsule preview in short mobile windows', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    Object.assign(viewport, { width: 420, height: 246, x: 24, y: 190, capsuleWidth: 136, capsuleHeight: 32 });
  });

  afterEach(() => {
    try {
      React.act(() => root.unmount());
    } finally {
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it('fits above a low composer pill when the space below is cropped by split view', () => {
    const { preview } = open();
    expect(preview.style.top).toBe('');
    expect(preview.style.bottom).toBe('64px');
    expect(preview.style.maxHeight).toBe('166px');
    expect(preview.style.left).toBe('24px');
    expect(preview.textContent).toContain('A quoted example');
    click('quoteCapsule.previewBackdrop');
    expect(findByTestId('quoteCapsule.preview')).toBeNull();
  });

  it('bounds the scrollable card height when a high pill leaves more room below', () => {
    viewport.y = 24;
    const { preview } = open();
    expect(preview.style.top).toBe('64px');
    expect(preview.style.maxHeight).toBe('166px');
  });

  it('keeps ordinary bubble placement and backdrop dismissal in a tall window', () => {
    Object.assign(viewport, { height: 760, x: 350, y: 500, capsuleWidth: 50 });
    const { preview } = open('bubble');
    expect(preview.style.bottom).toBe('268px');
    expect(preview.style.maxHeight).toBe('256px');
    expect(preview.style.right).toBe('20px');
    click('quoteCapsule.previewBackdrop');
    expect(findByTestId('quoteCapsule.preview')).toBeNull();
  });

  it('reclamps an already open bubble when the window shrinks', () => {
    Object.assign(viewport, { height: 760, x: 350, y: 500, capsuleWidth: 50 });
    const { preview, rerender } = open('bubble');
    expect(preview.style.bottom).toBe('268px');
    expect(preview.style.maxHeight).toBe('256px');
    expect(preview.style.right).toBe('20px');
    viewport.height = 160;
    rerender();
    expect(preview.style.bottom).toBe('16px');
    expect(preview.style.maxHeight).toBe('128px');
  });

  it('keeps a viewport-bounded preview when neither side is tall enough to read', () => {
    Object.assign(viewport, { height: 100, y: 38, capsuleHeight: 24 });
    const { preview } = open();
    expect(preview.style.top).toBe('16px');
    expect(preview.style.maxHeight).toBe('68px');
  });
});
