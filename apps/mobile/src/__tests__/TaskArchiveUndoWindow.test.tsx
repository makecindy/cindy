// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdaptiveWindowProvider } from '@/platform/AdaptiveWindow';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { showTaskArchiveUndo, TaskArchiveUndoHost, TaskArchiveUndoSlot } from '@/session/TaskArchiveUndoNotice';
import { spacing } from '@/theme/tokens';

const windowState = vi.hoisted(() => ({
  size: { width: 960, height: 800 },
  insets: { top: 24, bottom: 24, left: 8, right: 16 },
  emit: null as null | ((event: { nativeEvent: Partial<WindowGeometry> }) => void),
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  useWindowDimensions: () => windowState.size,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
  View: ({ children, testID, style }: { children?: ReactNode; testID?: string; style: unknown }) => {
    const { left, right, bottom } = Object.assign({}, ...[style].flat());
    return <div data-testid={testID} style={{ left, right, bottom }}>{children}</div>;
  },
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress(): void }) => <button onClick={onPress}>{children}</button>,
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => windowState.insets }));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) => name === 'CindyWindowLayout' ? { windowLayoutAvailable: true } : null,
  requireNativeViewManager: () => ({ onGeometryChange }: { onGeometryChange: typeof windowState.emit }) => {
    windowState.emit = onGeometryChange;
    return null;
  },
}));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('@/theme', () => ({ useThemedStyles: (make: (colors: object) => unknown) => make({}) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, args?: { title: string }) => args?.title ?? key }) }));

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
function render(composer: boolean) {
  act(() => root.render(<AdaptiveWindowProvider>
    <TaskArchiveUndoHost /><section><TaskArchiveUndoSlot active={composer} /></section>
  </AdaptiveWindowProvider>));
}
function report(regions: WindowGeometry['regions']) {
  act(() => windowState.emit!({ nativeEvent: { ...windowState.size, regions, reservedRegionsSupported: true } }));
}
function bounds() {
  const parent = container.querySelector<HTMLElement>('[data-testid="taskArchiveUndo"]')!.parentElement!;
  return [parent.style.left, parent.style.right, parent.style.bottom];
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  windowState.size = { width: 960, height: 800 };
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => vi.runAllTimers());
  act(() => root.unmount());
  vi.useRealTimers();
});

it('keeps floating Undo on one usable side after leaving a task and resizing across a vertical hinge', () => {
  const undo = vi.fn();
  render(true);
  act(() => showTaskArchiveUndo('Archived task', undo));
  report([{ kind: 'division', x: 666, y: 0, width: 36, height: 800 }]);
  expect(container.querySelector('section button')).not.toBeNull();
  render(false);
  expect(container.querySelectorAll('button')).toHaveLength(1);
  expect(bounds()).toEqual(['8px', '294px', `${24 + spacing.lg}px`]);
  report([{ kind: 'division', x: 280, y: 0, width: 24, height: 800 }]);
  expect(bounds()).toEqual(['304px', '16px', `${24 + spacing.lg}px`]);
  act(() => container.querySelector('button')!.click());
  expect(undo).toHaveBeenCalledOnce();
  expect(container.textContent).toBe('');
});

it('releases the old hinge constraints on a phone-sized window without extending the undo deadline', () => {
  render(false);
  const undo = vi.fn();
  act(() => showTaskArchiveUndo('Archived task', undo));
  const ordinary = ['0px', '0px', `${24 + spacing.lg}px`];
  expect(bounds()).toEqual(ordinary);
  report([{ kind: 'division', x: 468, y: 0, width: 24, height: 800 }]);
  expect(bounds()).toEqual(['8px', '492px', ordinary[2]]);
  act(() => vi.advanceTimersByTime(7000));
  windowState.size = { width: 390, height: 800 };
  render(false);
  expect(bounds()).toEqual(ordinary);
  report([{ kind: 'division', x: 0, y: 400, width: 390, height: 0 }]);
  expect(bounds()).toEqual(ordinary);
  act(() => vi.advanceTimersByTime(1000));
  expect(container.textContent).toBe('');
  expect(undo).not.toHaveBeenCalled();
});

it('keeps the ordinary phone placement and restores through the same action without a native fold report', () => {
  windowState.size = { width: 390, height: 800 };
  render(false);
  const undo = vi.fn();
  act(() => showTaskArchiveUndo('Archived task', undo));
  expect(bounds()).toEqual(['0px', '0px', `${24 + spacing.lg}px`]);
  act(() => container.querySelector('button')!.click());
  expect(undo).toHaveBeenCalledOnce();
  expect(container.textContent).toBe('');
});
