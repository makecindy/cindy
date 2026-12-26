// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AskUserSheetContainer, type AskUserSheetContainerProps } from '@/session/AskUserSheetContainer';
import { ASK_SHEET_GRABBER_TOUCH_HEIGHT, askSheetGrabberTouchPadding } from '@/session/askSheetDragModel';

const native = vi.hoisted(() => ({
  keyboardDismiss: vi.fn(),
  dragZone: {} as Record<string, unknown>,
  animatedStyle: null as null | (() => Record<string, number>),
}));

vi.mock('expo-constants', () => ({
  default: { executionEnvironment: 'storeClient' },
  ExecutionEnvironment: { StoreClient: 'storeClient' },
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const resolve = (style: unknown) =>
    typeof style === 'function' ? (style as (state: { pressed: boolean }) => unknown)({ pressed: false }) : style;
  const view = (tag: string) => ({
    children, hitSlop, onPress, style, testID, ...rest
  }: { children?: ReactNode; hitSlop?: unknown; onPress?: () => void; style?: unknown; testID?: string }) => {
    if (testID === 'interaction.ask.dragHandle') native.dragZone = rest;
    return createElement(tag, {
      'data-hit-slop': hitSlop === undefined ? undefined : JSON.stringify(hitSlop),
      'data-native-style': JSON.stringify(resolve(style)),
      'data-testid': testID,
      onClick: onPress,
    }, children);
  };
  return {
    Keyboard: { dismiss: native.keyboardDismiss },
    PanResponder: { create: (handlers: Record<string, unknown>) => ({ panHandlers: handlers }) },
    Platform: { OS: 'ios' },
    Pressable: view('button'),
    ScrollView: view('div'),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    View: view('div'),
  };
});

vi.mock('react-native-reanimated', async () => {
  const { createElement, useRef } = await import('react');
  const AnimatedView = ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', { 'data-testid': testID }, children);
  return {
    default: { View: AnimatedView },
    Easing: { bezier: () => ({}) },
    cancelAnimation: vi.fn(),
    runOnJS: (fn: unknown) => fn,
    runOnUI: (fn: unknown) => fn,
    useAnimatedStyle: (calculate: () => Record<string, number>) => {
      native.animatedStyle = calculate;
      return {};
    },
    useSharedValue: (value: unknown) => useRef({ value }).current,
    withTiming: (value: number) => value,
  };
});

vi.mock('@/platform/gestureHandler', () => {
  const gesture = {
    activeOffsetY: () => gesture,
    failOffsetX: () => gesture,
    onBegin: () => gesture,
    onFinalize: () => gesture,
    onUpdate: () => gesture,
  };
  return {
    GestureDetector: ({ children }: { children?: ReactNode }) => children,
    Gesture: { Pan: () => gesture },
  };
});

vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => false }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors),
  };
});

vi.mock('@/session/InteractionPanel', async () => {
  const { createContext } = await import('react');
  return { AskSheetHeaderWrapContext: createContext<(node: ReactNode) => ReactNode>(() => null) };
});

vi.mock('@/session/usePendingQuestionScroll', async () => {
  const { createContext } = await import('react');
  return { PendingAnswerTrailingInsetContext: createContext<(inset: number) => void>(() => {}) };
});

let root: Root;
let host: HTMLDivElement;
const pendingQuestionScroll = {
  scrollRef: null,
  onBlur: vi.fn(),
  onContentSizeChange: vi.fn(),
  onFocus: vi.fn(),
  onLayout: vi.fn(),
  setTrailingInset: vi.fn(),
} as unknown as AskUserSheetContainerProps['pendingQuestionScroll'];

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.keyboardDismiss.mockClear();
  native.dragZone = {};
  native.animatedStyle = null;
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

function render(overrides: Partial<AskUserSheetContainerProps> = {}) {
  const props: AskUserSheetContainerProps = {
    bounds: { half: 350, full: 720 },
    children: createElement('span', null, 'question'),
    onCollapse: vi.fn(),
    onSnapChange: vi.fn(),
    pendingQuestionScroll,
    snap: 'half',
    ...overrides,
  };
  act(() => root.render(createElement(AskUserSheetContainer, props)));
  return props;
}

const element = (id: string) => host.querySelector(`[data-testid="${id}"]`)!;
const styleOf = (node: Element) => Object.assign(
  {},
  ...[JSON.parse(node.getAttribute('data-native-style') ?? 'null')]
    .flat(Infinity)
    .filter((part) => part && typeof part === 'object'),
) as Record<string, number>;

function grabberHeights() {
  const button = styleOf(element('interaction.ask.grabberButton'));
  const bar = styleOf(element('interaction.ask.grabberButton').firstElementChild!);
  const zone = styleOf(element('interaction.ask.dragHandle'));
  const buttonHeight = Math.max(
    button.minHeight ?? 0,
    (button.paddingTop ?? 0) + (button.paddingBottom ?? 0) + (bar.height ?? 0),
  );
  return {
    bar,
    button,
    buttonHeight,
    zone,
    zoneHeight: (zone.paddingTop ?? 0) + (zone.paddingBottom ?? 0) + buttonHeight,
  };
}

type DragZonePanHandlers = {
  onStartShouldSetPanResponder(): boolean;
  onMoveShouldSetPanResponder(event: unknown, gesture: { dx: number; dy: number }): boolean;
  onPanResponderGrant(): void;
  onPanResponderMove(event: unknown, gesture: { dy: number }): void;
  onPanResponderReject(): void;
  onPanResponderRelease(event: unknown, gesture: { vy: number }): void;
  onPanResponderTerminate(): void;
};
const dragZone = () => native.dragZone as unknown as DragZonePanHandlers;
const sheetHeight = () => native.animatedStyle!().maxHeight;

describe('AskUserSheetContainer grabber', () => {
  it('gives the drag zone and the grabber button a 44 pt touch height without hitSlop', () => {
    render();
    const { bar, button, buttonHeight, zone, zoneHeight } = grabberHeights();
    expect.soft(zoneHeight).toBeGreaterThanOrEqual(44);
    expect.soft(buttonHeight).toBeGreaterThanOrEqual(44);
    expect.soft(zoneHeight).toBe(buttonHeight);
    expect.soft(zone.paddingTop ?? 0).toBe(0);
    expect.soft(zone.paddingBottom ?? 0).toBe(0);
    expect.soft(button.alignSelf).toBe('stretch');
    expect.soft(button.minHeight).toBe(ASK_SHEET_GRABBER_TOUCH_HEIGHT);
    expect.soft([bar.height, bar.width]).toEqual([4, 36]);
    expect.soft(element('interaction.ask.grabberButton').getAttribute('data-hit-slop')).toBeNull();
    const padding = askSheetGrabberTouchPadding();
    expect.soft([button.paddingTop, button.paddingBottom]).toEqual([padding.top, padding.bottom]);
  });

  it('still toggles between half and full on tap and collapses when the sheet cannot grow', async () => {
    const props = render();
    const grabber = () => host.querySelector<HTMLButtonElement>('[data-testid="interaction.ask.grabberButton"]')!;
    await act(async () => grabber().click());
    expect(native.keyboardDismiss).toHaveBeenCalled();
    expect(props.onSnapChange).toHaveBeenCalledWith('full');
    await act(async () => root.render(createElement(AskUserSheetContainer, { ...props, snap: 'full' })));
    await act(async () => grabber().click());
    expect(props.onSnapChange).toHaveBeenLastCalledWith('half');
    const cramped = render({ bounds: { half: 350, full: 360 } });
    await act(async () => grabber().click());
    expect(cramped.onCollapse).toHaveBeenCalledOnce();
    expect(cramped.onSnapChange).not.toHaveBeenCalled();
  });

  it('lets the drag zone take over a drag that starts on the grabber button (store client fallback)', () => {
    const props = render();
    const zone = dragZone();
    expect(zone.onStartShouldSetPanResponder()).toBe(true);
    expect(zone.onMoveShouldSetPanResponder).toBeTypeOf('function');
    expect(zone.onMoveShouldSetPanResponder({}, { dx: 0, dy: 3 })).toBe(false);
    expect(zone.onMoveShouldSetPanResponder({}, { dx: 20, dy: -40 })).toBe(false);
    expect(sheetHeight()).toBe(350);
    expect(zone.onMoveShouldSetPanResponder({}, { dx: 0, dy: 12 })).toBe(true);
    zone.onPanResponderGrant();
    zone.onPanResponderMove({}, { dy: 150 });
    expect(sheetHeight()).toBe(350 - 12 - 150);
    zone.onPanResponderRelease({}, { vy: 0 });
    expect(props.onCollapse).toHaveBeenCalledOnce();
    expect(props.onSnapChange).not.toHaveBeenCalled();
  });

  it.each([
    { dy: 150, height: 350 - 150, settle: 'collapse' },
    { dy: -200, height: 350 + 200, settle: 'full' },
  ])('applies the takeover displacement even when the finger lifts right after a $dy pt takeover', ({ dy, height, settle }) => {
    const props = render();
    const zone = dragZone();
    expect(zone.onMoveShouldSetPanResponder).toBeTypeOf('function');
    expect(zone.onMoveShouldSetPanResponder({}, { dx: 0, dy })).toBe(true);
    zone.onPanResponderGrant();
    expect(sheetHeight()).toBe(height);
    zone.onPanResponderRelease({}, { vy: 0 });
    if (settle === 'collapse') {
      expect(props.onCollapse).toHaveBeenCalledOnce();
      expect(props.onSnapChange).not.toHaveBeenCalled();
      return;
    }
    expect(props.onSnapChange).toHaveBeenCalledExactlyOnceWith(settle);
    expect(props.onCollapse).not.toHaveBeenCalled();
  });

  it.each(['release', 'terminate', 'reject'])('drops the takeover offset once the drag ends with %s', (ending) => {
    render();
    const zone = dragZone();
    expect(zone.onMoveShouldSetPanResponder).toBeTypeOf('function');
    expect(zone.onMoveShouldSetPanResponder({}, { dx: 0, dy: -10 })).toBe(true);
    if (ending === 'reject') {
      zone.onPanResponderReject();
      expect(sheetHeight()).toBe(350);
    } else {
      zone.onPanResponderGrant();
      zone.onPanResponderMove({}, { dy: -40 });
      expect(sheetHeight()).toBe(350 + 10 + 40);
      if (ending === 'release') zone.onPanResponderRelease({}, { vy: 0 });
      else zone.onPanResponderTerminate();
      expect(sheetHeight()).toBe(350);
    }
    zone.onPanResponderGrant();
    zone.onPanResponderMove({}, { dy: -40 });
    expect(sheetHeight()).toBe(350 + 40);
  });
});
