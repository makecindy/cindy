// @vitest-environment jsdom
import { useEffect, useImperativeHandle, type PropsWithChildren, type Ref } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConnectionNoticeOverlay, ConnectionNoticeProvider } from '@/components/ConnectionNoticeOverlay';
import { GeometryContext } from '@/platform/geometryContext';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { spacing } from '@/theme/tokens';

const state = vi.hoisted(() => ({
  platform: { OS: 'android' }, anchor: { x: 0, width: 960 },
}));
vi.mock('expo-router', () => ({
  useFocusEffect: (effect: () => () => void) => useEffect(effect, [effect]),
}));
vi.mock('react-native', () => ({
  Platform: state.platform,
  StyleSheet: { create: (styles: unknown) => styles },
  useWindowDimensions: () => ({ width: 960, height: 720 }),
  View: ({ children, ref, style }: PropsWithChildren<{ ref?: Ref<unknown>; style: unknown }>) => {
    useImperativeHandle(ref, () => ({
      measureLayout: (_host: unknown, report: (x: number, y: number, width: number) => void) =>
        report(state.anchor.x, 64, state.anchor.width),
    }), []);
    const { top, left, width } = Object.assign({}, ...[style].flat());
    return <div style={{ top, left, width }}>{children}</div>;
  },
}));

const flat: WindowGeometry = {
  width: 960, height: 720, insets: { left: 0, top: 24, right: 0, bottom: 24 },
  barEdge: 'none', regularHeight: true, regularWidth: true, regions: [], reservedRegionsSupported: true,
};
const fold = (x: number, width = 32): WindowGeometry => ({
  ...flat, regions: [{ kind: 'division', x, y: 0, width, height: flat.height }],
});
const retry = vi.fn();
const content = <ConnectionNoticeProvider>
  <ConnectionNoticeOverlay><button onClick={retry}>Retry</button></ConnectionNoticeOverlay>
</ConnectionNoticeProvider>;
const screen = (geometry: WindowGeometry | null) => <GeometryContext.Provider value={geometry}>{content}</GeometryContext.Provider>;
function expectBounds(button: HTMLElement, start: number, end: number) {
  const { top, left, width } = button.parentElement!.style;
  expect([top, left, width]).toEqual([
    `${64 + spacing.sm}px`, `${start + spacing.md}px`, `${end - start - 2 * spacing.md}px`,
  ]);
}
afterEach(() => {
  cleanup();
  state.platform.OS = 'android';
  state.anchor = { x: 0, width: 960 };
  retry.mockClear();
});

it('moves the same retry notice when only the Android fold changes', () => {
  const view = render(screen(flat));
  const button = view.getByRole('button');
  expectBounds(button, 0, 960);
  view.rerender(screen(fold(300)));
  expectBounds(button, 332, 960);
  view.rerender(screen(fold(872)));
  expectBounds(button, 0, 872);
  fireEvent.click(button);
  expect(retry).toHaveBeenCalledOnce();
  view.rerender(screen(flat));
  expect(view.getByRole('button')).toBe(button);
  expectBounds(button, 0, 960);
});

it('compares the usable widths after side insets even at a zero-width crease', () => {
  const view = render(screen({ ...fold(480, 0), insets: { ...flat.insets, left: 4, right: 40 } }));
  expectBounds(view.getByRole('button'), 4, 480);
});

it.each([
  [180, 411, 180, 396],
  [0, 280, 0, 280],
  [460, 460, 460, 920],
])('uses only the measured part of the pane for an anchor at %i', (x, width, start, end) => {
  state.anchor = { x, width };
  const view = render(screen(fold(396)));
  expectBounds(view.getByRole('button'), start, end);
});

it('keeps a notice out of the hinge while its anchor has no usable width', () => {
  state.anchor = { x: 300, width: 32 };
  const view = render(screen(fold(300)));
  expect(view.queryByRole('button')).toBeNull();
  view.rerender(screen(flat));
  expectBounds(view.getByRole('button'), 300, 332);
});

it('does not constrain iOS, a horizontal fold, or a missing geometry provider', () => {
  state.platform.OS = 'ios';
  const view = render(screen(fold(300)));
  expectBounds(view.getByRole('button'), 0, 960);
  state.platform.OS = 'android';
  view.rerender(screen({ ...flat, regions: [{ kind: 'division', x: 0, y: 320, width: 960, height: 24 }] }));
  expectBounds(view.getByRole('button'), 0, 960);
  view.rerender(screen(null));
  expectBounds(view.getByRole('button'), 0, 960);
});
