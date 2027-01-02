// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useHomeDrawerPull } from '@/session/useHomeDrawerPull';

const driver = vi.hoisted(() => ({
  platform: { OS: 'ios' },
  modal: false,
  begin: vi.fn(), open: vi.fn(), activate: vi.fn(), fail: vi.fn(),
}));
vi.mock('react-native', () => ({ Platform: driver.platform, useWindowDimensions: () => ({ width: 390 }) }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ left: 0 }) }));
vi.mock('react-native-reanimated', async () => {
  const { useRef } = await import('react');
  return {
    useSharedValue: (value: unknown) => useRef({ value }).current,
    cancelAnimation: vi.fn(),
    runOnJS: (fn: unknown) => fn,
  };
});
vi.mock('@/session/nativeModalPresentation', () => ({ useHasActiveNativeModal: () => driver.modal }));
vi.mock('@/session/SessionPaneDivider', () => ({ usePaneEdgeInset: () => 0 }));
vi.mock('@/platform/gestureHandler', () => ({
  Gesture: { Pan() {
    const props: Record<string, unknown> = {};
    const chain = new Proxy({ props }, { get: (target, key: string) => key === 'props' ? target.props :
      (value: unknown) => { props[key] = value; return chain; } });
    return chain;
  } },
}));

type Point = { absoluteX: number; absoluteY: number };
type Touch = (event: { allTouches: Point[]; numberOfTouches: number }, manager: typeof driver) => void;
type Pan = {
  enabled: boolean;
  hitSlop: { left: number; width: number };
  onTouchesDown: Touch;
  onTouchesMove: Touch;
  onStart(event: Point): void;
  onUpdate(event: Point): void;
  onFinalize(event: Point & { velocityX: number }, success: boolean): void;
};

let root: Root;
let pull: ReturnType<typeof useHomeDrawerPull>;
let pan: Pan;
function Probe({ enabled = true, systemGestureLeft, listLeft = 0 }: {
  enabled?: boolean; systemGestureLeft?: number; listLeft?: number;
}) {
  pull = useHomeDrawerPull({ enabled, systemGestureLeft, listLeft, onBegin: driver.begin, onOpen: driver.open });
  pan = (pull.gesture as unknown as { props: Pan }).props;
  return null;
}
function point(x: number, y = 0) {
  return { absoluteX: 10 + x, absoluteY: 100 + y };
}
function touch(x: number, y = 0) {
  return { allTouches: [point(x, y)], numberOfTouches: 1 };
}
function start() {
  pan.onTouchesDown(touch(0), driver);
  pan.onTouchesMove(touch(8, 2), driver);
  expect(driver.activate).toHaveBeenCalledOnce();
  act(() => pan.onStart(point(8, 2)));
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  driver.platform.OS = 'ios';
  driver.modal = false;
  root = createRoot(document.createElement('div'));
  act(() => root.render(<Probe />));
});
afterEach(() => { act(() => root.unmount()); });

it('reserves the same strip for the pan and row gestures, adjusting for system back and list padding', () => {
  expect(pan.hitSlop.width).toBe(24);
  expect(pull.rowInset).toBe(24);
  driver.platform.OS = 'android';
  act(() => root.render(<Probe systemGestureLeft={30} listLeft={6} />));
  expect(pan.hitSlop).toEqual({ left: -24, width: 24 });
  expect(pull.rowInset).toBe(48);
  act(() => root.render(<Probe systemGestureLeft={0} />));
  expect(pull.rowInset).toBe(24);
  act(() => root.render(<Probe />));
  expect(pull.rowInset).toBe(48);
  driver.modal = true;
  act(() => root.render(<Probe />));
  expect(pan.enabled).toBe(false);
  expect(pull.rowInset).toBe(0);
});

it.each([[0, -8], [3, 10], [-10, 1], [12, 8]])('yields at the first decisive move (%i, %i)', (x, y) => {
  pan.onTouchesDown(touch(0), driver);
  pan.onTouchesMove(touch(5, 4), driver);
  expect(driver.fail).not.toHaveBeenCalled();
  pan.onTouchesMove(touch(x, y), driver);
  expect(driver.fail).toHaveBeenCalledOnce();
  expect(driver.activate).not.toHaveBeenCalled();
  expect(driver.begin).not.toHaveBeenCalled();
});

it.each([
  [106, 800, true, false],
  [107, 0, true, true],
  [24, 801, true, true],
  [190, 900, false, false],
] as const)('settles at %i points and velocity %i, success %s', (distance, velocityX, success, opens) => {
  start();
  expect(pull.pulling).toBe(true);
  expect(driver.begin).toHaveBeenCalledOnce();
  expect(pull.progress.value).toBeCloseTo(8 / 320);
  pan.onTouchesMove(touch(15, 80), driver);
  expect(driver.fail).not.toHaveBeenCalled();
  pan.onUpdate(point(80));
  expect(pull.progress.value).toBe(0.25);
  act(() => pan.onFinalize({ ...point(distance), velocityX }, success));
  expect(pull.pulling).toBe(false);
  expect(driver.open).toHaveBeenCalledTimes(opens ? 1 : 0);
});

it('cannot open from a late release after the home page loses focus', () => {
  start();
  act(() => root.render(<Probe enabled={false} />));
  expect(pull.pulling).toBe(false);
  act(() => pan.onFinalize({ ...point(240), velocityX: 1000 }, true));
  expect(driver.open).not.toHaveBeenCalled();
});
