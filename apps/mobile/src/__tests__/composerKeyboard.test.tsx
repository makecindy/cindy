// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  KeyboardEvent,
  KeyboardEventName,
  KeyboardMetrics,
} from 'react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAppForegroundStateForTests } from '@/platform/appForegroundState';
import { GeometryContext } from '@/platform/geometryContext';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { ComposerKeyboardAvoidingView } from '@/session/ComposerKeyboardAvoidingView';
import { useMobileKeyboardState } from '@/session/useMobileKeyboardState';
import { __resetDockedKeyboardHeightsForTest } from '@/session/keyboardOverlap';
import { useComposerCardTransition } from '@/session/useComposerCardTransition';
import {
  NATIVE_MODAL_TEARDOWN_SETTLE_MS,
  useNativeSheetPresentation,
} from '@/session/nativeModalPresentation';
import { motionDuration } from '@/theme/tokens';
import { usePendingQuestionScroll } from '@/session/usePendingQuestionScroll';

const native = vi.hoisted(() => ({
  platform: { OS: 'ios', isPad: false },
  viewport: { width: 390, height: 844, scale: 3, fontScale: 1 },
  shown: false,
  metrics: undefined as KeyboardMetrics | undefined,
  reducedMotion: false as boolean | null,
  listeners: new Map<KeyboardEventName, Set<(event: KeyboardEvent) => void>>(),
  appState: 'active' as 'active' | 'background' | 'inactive',
  appStateListeners: new Set<(state: 'active' | 'background' | 'inactive') => void>(),
  schedule: vi.fn(),
  configure: vi.fn(),
  crossFade: vi.fn<() => Promise<boolean>>(),
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  type Props = {
    children?: ReactNode;
    style?: object | object[];
    behavior?: string;
  };
  const View = ({ children, style }: Props) =>
    createElement(
      'div',
      {
        'data-container': 'view',
        style: Array.isArray(style) ? Object.assign({}, ...style) : style,
      },
      children,
    );
  return {
    View,
    KeyboardAvoidingView: ({ children, behavior, style }: Props) =>
      createElement(
        'div',
        {
          'data-container': 'kav',
          'data-behavior': behavior,
          style,
        },
        children,
      ),
    Platform: native.platform,
    useWindowDimensions: () => native.viewport,
    AppState: {
      get currentState() {
        return native.appState;
      },
      addEventListener: (
        _event: string,
        listener: (state: 'active' | 'background' | 'inactive') => void,
      ) => {
        native.appStateListeners.add(listener);
        return { remove: () => { native.appStateListeners.delete(listener); } };
      },
    },
    Keyboard: {
      get isVisible() {
        return native.platform.OS === 'web' ? undefined : () => native.shown;
      },
      get metrics() {
        return native.platform.OS === 'web' ? undefined : () => native.metrics;
      },
      addListener: (
        name: KeyboardEventName,
        listener: (event: KeyboardEvent) => void,
      ) => {
        const listeners = native.listeners.get(name) ?? new Set();
        native.listeners.set(name, listeners);
        listeners.add(listener);
        return { remove: () => listeners.delete(listener) };
      },
      scheduleLayoutAnimation: native.schedule,
    },
    LayoutAnimation: { configureNext: native.configure },
    AccessibilityInfo: { prefersCrossFadeTransitions: native.crossFade },
    UIManager: {},
  };
});
const storage = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { storage.set(key, value); }),
  },
}));
vi.mock('@/hooks/useReduceMotion', () => ({
  getCachedReduceMotionEnabled: () => native.reducedMotion,
  useReduceMotionEnabled: () => native.reducedMotion,
}));

function NativeSheetProbe() {
  useNativeSheetPresentation({ kind: 'composer-sheet', name: 'test.sheet', visible: true });
  return null;
}

function Harness({
  active = false,
  inset = 0,
  enabled = true,
  sheetOpen = false,
  nativeSheet = false,
  adaptive = null,
}: {
  active?: boolean;
  inset?: number;
  enabled?: boolean;
  sheetOpen?: boolean;
  nativeSheet?: boolean;
  adaptive?: WindowGeometry | null;
}) {
  return (
    <GeometryContext.Provider value={adaptive}>
      <HarnessInner
        active={active}
        inset={inset}
        enabled={enabled}
        sheetOpen={sheetOpen}
        nativeSheet={nativeSheet}
      />
    </GeometryContext.Provider>
  );
}

function HarnessInner({
  active,
  inset,
  enabled,
  sheetOpen,
  nativeSheet,
}: {
  active: boolean;
  inset: number;
  enabled: boolean;
  sheetOpen: boolean;
  nativeSheet: boolean;
}) {
  const keyboard = useMobileKeyboardState(enabled);
  useComposerCardTransition(active, keyboard, sheetOpen);
  return (
    <ComposerKeyboardAvoidingView
      keyboard={keyboard}
      bottomInset={inset}
      behavior="height"
    >
      <output data-height={keyboard.height} data-visible={keyboard.visible} />
      {nativeSheet ? <NativeSheetProbe /> : null}
    </ComposerKeyboardAvoidingView>
  );
}

function keyboardEvent(
  screenY = 544,
  height = 300,
  duration = 360,
): KeyboardEvent {
  return {
    duration,
    easing: 'keyboard',
    startCoordinates: { screenX: 0, screenY: 844, width: 390, height: 0 },
    isEventFromThisApp: true,
    endCoordinates: { screenX: 0, screenY, width: 390, height },
  };
}

let root: Root;
let container: HTMLDivElement;
function render(props: Parameters<typeof Harness>[0] = {}) {
  act(() => root.render(<Harness {...props} />));
}
function emit(name: KeyboardEventName, event = keyboardEvent()) {
  act(() => {
    if (name === 'keyboardDidShow') {
      native.shown = true;
      native.metrics = event.endCoordinates;
    } else if (name === 'keyboardDidHide') {
      native.shown = false;
      native.metrics = undefined;
    }
    for (const listener of native.listeners.get(name) ?? []) listener(event);
  });
}
function height() {
  return Number(container.querySelector('output')?.getAttribute('data-height'));
}
function padding() {
  return (container.firstElementChild as HTMLElement).style.paddingBottom;
}

it.each([664, 700])('lifts the composer by the window-local overlap with screenY=%s in Duo Split View', (screenY) => {
  native.viewport = { width: 466, height: 678, scale: 3, fontScale: 1 };
  const geometry = { width: 466, height: 678, keyboardOverlap: 278 } as any;
  act(() => root.render(<Harness adaptive={geometry} />));
  const originalEvent = keyboardEvent(screenY, 278);
  const event = { ...originalEvent, endCoordinates: { ...originalEvent.endCoordinates, width: 942 } };
  emit('keyboardWillShow', event);
  expect(height()).toBe(278);
  expect(padding()).toBe('278px');
  emit('keyboardDidShow', event);
  expect(height()).toBe(278);
  act(() => root.render(<Harness adaptive={{ ...geometry, keyboardOverlap: 310 }} />));
  expect(height()).toBe(310);
  emit('keyboardWillHide', event);
  expect(height()).toBe(0);
});

it.each([false, true])('retains split-window frames until native overlap arrives (isPad=%s)', (isPad) => {
  native.platform.isPad = isPad;
  native.viewport = { width: 466, height: 678, scale: 3, fontScale: 1 };
  const geometry = { width: 466, height: 678, keyboardOverlap: 0 } as WindowGeometry;
  const originalEvent = keyboardEvent(700, 278);
  const event = { ...originalEvent, endCoordinates: { ...originalEvent.endCoordinates, width: 942 } };
  render({ adaptive: geometry });
  emit('keyboardWillShow', event);
  emit('keyboardDidShow', event);
  expect(height()).toBe(0);
  render({ adaptive: { ...geometry, keyboardOverlap: 278 } });
  expect(height()).toBe(278);
  expect(padding()).toBe('278px');
  render({ adaptive: geometry });
  expect(height()).toBe(0);
  render({ adaptive: { ...geometry, keyboardOverlap: 310 } });
  expect(height()).toBe(310);
  emit('keyboardWillHide', event);
  emit('keyboardDidHide', event);
  render({ adaptive: { ...geometry, keyboardOverlap: 278 } });
  expect(height()).toBe(0);
});

describe('pending question input visibility', () => {
  let controls: ReturnType<typeof usePendingQuestionScroll>;
  function QuestionHarness({ requestId }: { requestId: string | null }) {
    controls = usePendingQuestionScroll(requestId);
    return null;
  }
  it('stops revealing a removed input without requiring a blur event', () => {
    act(() => root.render(<QuestionHarness requestId="q1" />));
    const viewport = { offset: 0, end: 600 };
    controls.scrollRef.current = {
      scrollToEnd: () => { viewport.offset = viewport.end; },
    } as unknown as NonNullable<typeof controls.scrollRef.current>;
    let focused = true;
    const input = { isFocused: () => focused };
    controls.onFocus({ target: input } as unknown as Parameters<typeof controls.onFocus>[0]);
    expect(viewport.offset).toBe(600);
    viewport.end = 700;
    controls.reveal();
    expect(viewport.offset).toBe(700);
    focused = false;
    viewport.offset = 0;
    controls.reveal();
    expect(viewport.offset).toBe(0);
  });

  it('does not carry focus into another queued question or a non-question panel', () => {
    act(() => root.render(<QuestionHarness requestId="q1" />));
    let offset = 0;
    controls.scrollRef.current = {
      scrollToEnd: () => { offset = 600; },
    } as unknown as NonNullable<typeof controls.scrollRef.current>;
    const event = { target: { isFocused: () => true } } as unknown as Parameters<typeof controls.onFocus>[0];
    controls.onFocus(event);
    expect(offset).toBe(600);
    for (const requestId of ['q2', null]) {
      offset = 0;
      act(() => root.render(<QuestionHarness requestId={requestId} />));
      controls.reveal();
      expect(offset).toBe(0);
    }
    act(() => root.render(<QuestionHarness requestId="q2" />));
    controls.onFocus(event);
    expect(offset).toBe(600);
  });

  it('keeps a free-text question readable by stopping at the answer box', () => {
    act(() => root.render(<QuestionHarness requestId="q1" />));
    let offset = -1;
    controls.scrollRef.current = {
      scrollTo: ({ y }: { y: number }) => { offset = y; },
      scrollToEnd: () => { offset = 126; },
    } as unknown as NonNullable<typeof controls.scrollRef.current>;
    controls.onLayout({ nativeEvent: { layout: { height: 244 } } } as Parameters<typeof controls.onLayout>[0]);
    controls.onContentSizeChange(390, 370);
    expect(offset).toBe(-1);
    controls.setTrailingInset(72);
    controls.onFocus({ target: { isFocused: () => true } } as unknown as Parameters<typeof controls.onFocus>[0]);
    expect(offset).toBe(54);
    controls.onContentSizeChange(390, 300);
    expect(offset).toBe(0);
    controls.setTrailingInset(0);
    expect(offset).toBe(126);
  });
});

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.platform.OS = 'ios';
  native.platform.isPad = false;
  storage.clear();
  __resetDockedKeyboardHeightsForTest();
  native.viewport = { width: 390, height: 844, scale: 3, fontScale: 1 };
  native.shown = false;
  native.metrics = undefined;
  native.reducedMotion = false;
  native.listeners.clear();
  native.appState = 'active';
  native.appStateListeners.clear();
  resetAppForegroundStateForTests();
  native.schedule.mockReset();
  native.configure.mockReset();
  native.crossFade.mockReset().mockResolvedValue(false);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('composer keyboard geometry and motion', () => {
  it('does no keyboard work while disabled and refreshes native geometry when enabled again', () => {
    render({ enabled: false });
    expect(native.listeners.size).toBe(0);
    emit('keyboardDidShow');
    expect(height()).toBe(0);
    render();
    expect(height()).toBe(300);
    expect(native.schedule).not.toHaveBeenCalled();
    expect(native.configure).not.toHaveBeenCalled();
    render({ enabled: false });
    expect([...native.listeners.values()].every(listeners => listeners.size === 0)).toBe(true);
    emit('keyboardDidHide');
    render();
    expect(height()).toBe(0);
    emit('keyboardWillShow');
    expect(height()).toBe(300);
    expect(native.schedule).toHaveBeenCalledOnce();
  });

  it('ignores a delayed cross-fade query after disabling and reopening', async () => {
    let finish!: (crossFade: boolean) => void;
    native.crossFade.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    render();
    emit('keyboardWillShow', keyboardEvent(0, 844));
    render({ enabled: false });
    emit('keyboardDidShow', keyboardEvent(444, 400));
    render();
    await act(async () => finish(true));
    expect(height()).toBe(400);
  });

  it('updates both available height and iOS avoidance when an already-open keyboard changes height', () => {
    render();
    emit('keyboardWillShow');
    expect(height()).toBe(300);
    expect(padding()).toBe('300px');
    const emojiKeyboard = keyboardEvent(444, 400, 480);
    emit('keyboardWillChangeFrame', emojiKeyboard);
    expect(height()).toBe(400);
    expect(padding()).toBe('400px');
    expect(native.schedule).toHaveBeenLastCalledWith(emojiKeyboard);
    expect(container.querySelector('[data-container="kav"]')).toBeNull();
  });

  it('uses visible overlap while dragging down, including cancellation and the final few points', () => {
    render();
    emit('keyboardWillShow');
    for (const [top, expected] of [
      [744, 100],
      [840, 4],
      [844, 0],
      [544, 300],
    ]) {
      emit('keyboardWillChangeFrame', keyboardEvent(top, 300, 0));
      expect(height()).toBe(expected);
      expect(padding()).toBe(`${expected}px`);
    }
    expect(native.schedule).toHaveBeenCalledTimes(1);
    expect(native.configure).toHaveBeenLastCalledWith({
      duration: 0,
      update: { duration: 0, type: 'linear' },
    });
  });

  it('removes avoidance on hide and ignores late floating keyboard frames until the next show', () => {
    native.platform.isPad = true;
    render();
    emit('keyboardWillShow');
    emit('keyboardWillChangeFrame', keyboardEvent(300, 300));
    expect(padding()).toBe('0px');
    emit('keyboardWillHide');
    emit('keyboardWillChangeFrame');
    expect(height()).toBe(0);
    emit('keyboardWillShow');
    expect(height()).toBe(300);
  });

  it('does not move the whole page for a narrow floating iPad keyboard', () => {
    native.platform.isPad = true;
    render();
    const event = keyboardEvent();
    const floating = { ...event, endCoordinates: { ...event.endCoordinates, width: 250 } };
    emit('keyboardWillShow', floating);
    expect(height()).toBe(0);
  });

  it('uses only the part of an iPad keyboard crossing the current window bottom', () => {
    native.platform.isPad = true;
    render();
    const event = keyboardEvent();
    emit('keyboardWillShow', { ...event, endCoordinates: { ...event.endCoordinates, screenX: 220 } });
    expect(height()).toBe(0);
    emit('keyboardWillChangeFrame', { ...event, endCoordinates: { ...event.endCoordinates,
      screenX: -400, width: 1180, screenY: 740 } });
    expect(height()).toBe(104);
    emit('keyboardWillChangeFrame', { ...event, endCoordinates: { ...event.endCoordinates, screenX: -410 } });
    expect(height()).toBe(0);
  });

  it('keeps the last docked height when iPhone reports an impossible keyboard frame', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    native.viewport = { width: 400, height: 900, scale: 3, fontScale: 1 };
    const corner: KeyboardEvent = {
      duration: 383,
      easing: 'keyboard',
    startCoordinates: { screenX: 0, screenY: 844, width: 390, height: 0 },
    isEventFromThisApp: true,
      endCoordinates: { screenX: 192, screenY: 500, width: 274, height: 178 },
    };
    const frame = (screenY: number, height: number): KeyboardEvent => ({
      ...keyboardEvent(screenY, height),
      endCoordinates: { screenX: 0, screenY, width: 400, height },
    });
    render();
    emit('keyboardWillShow', corner);
    expect(height()).toBe(342);
    emit('keyboardWillHide', corner);
    emit('keyboardWillShow', frame(600, 300));
    emit('keyboardWillHide');
    emit('keyboardWillShow', corner);
    expect(height()).toBe(342);
    emit('keyboardWillHide', corner);
    now.mockReturnValue(110_000);
    emit('keyboardWillShow', frame(520, 380));
    emit('keyboardWillHide');
    expect(height()).toBe(0);
    expect(JSON.parse(storage.get('cindy.mobile.keyboard-docked-height.v2') ?? '{}')).toEqual({ 400: [300, 380] });
    emit('keyboardWillShow', corner);
    expect(height()).toBe(380);
    emit('keyboardDidChangeFrame', frame(368, 301));
    expect(height()).toBe(380);
    emit('keyboardWillHide', corner);
    now.mockReturnValue(120_000);
    emit('keyboardWillShow', frame(650, 250));
    expect(height()).toBe(250);
    emit('keyboardWillChangeFrame', corner);
    expect(height()).toBe(380);
    emit('keyboardWillHide', corner);
    expect(height()).toBe(0);
  });

  it('does not remember a docked frame that arrives while the window is rotating', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    native.viewport = { width: 420, height: 880, scale: 3, fontScale: 1 };
    render();
    native.viewport = { width: 880, height: 420, scale: 3, fontScale: 1 };
    now.mockReturnValue(20_000);
    render();
    const docked = (height: number): KeyboardEvent => ({
      ...keyboardEvent(420 - height, height),
      endCoordinates: { screenX: 0, screenY: 420 - height, width: 880, height },
    });
    const corner: KeyboardEvent = {
      ...keyboardEvent(),
      endCoordinates: { screenX: 0, screenY: 178, width: 274, height: 0 },
    };
    now.mockReturnValue(20_300);
    emit('keyboardWillShow', docked(300));
    expect(height()).toBe(300);
    emit('keyboardWillHide');
    emit('keyboardWillShow', corner);
    expect(height()).toBe(220);
    emit('keyboardWillHide', corner);
    now.mockReturnValue(22_000);
    emit('keyboardWillShow', docked(230));
    emit('keyboardWillHide');
    emit('keyboardWillShow', corner);
    expect(height()).toBe(230);
  });

  it('stops lifting for an occasional taller keyboard after ordinary keyboards return', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    native.viewport = { width: 466, height: 678, scale: 3, fontScale: 1 };
    const docked = (height: number): KeyboardEvent => ({
      ...keyboardEvent(678 - height, height),
      endCoordinates: { screenX: 0, screenY: 678 - height, width: 466, height },
    });
    const corner: KeyboardEvent = {
      ...keyboardEvent(),
      endCoordinates: { screenX: 192, screenY: 524, width: 274, height: 154 },
    };
    const show = (...heights: number[]) => {
      now.mockReturnValue(Date.now() + 10_000);
      heights.forEach((value, index) => {
        emit(index === 0 ? 'keyboardWillShow' : 'keyboardWillChangeFrame', docked(value));
        now.mockReturnValue(Date.now() + 300);
      });
      emit('keyboardWillHide');
    };
    const liftForImpossibleFrame = () => {
      emit('keyboardWillShow', corner);
      const lift = height();
      emit('keyboardWillHide', corner);
      return lift;
    };
    render();
    show(324);
    show(417);
    expect(liftForImpossibleFrame()).toBe(417);
    for (let i = 0; i < 6; i += 1) show(417, 324);
    expect(liftForImpossibleFrame()).toBe(324);
    expect(JSON.parse(storage.get('cindy.mobile.keyboard-docked-height.v2') ?? '{}'))
      .toEqual({ 466: [324, 324, 324, 324, 324, 324] });
  });

  it('recomputes an already-shown impossible frame once the saved height finishes loading', async () => {
    native.viewport = { width: 400, height: 900, scale: 3, fontScale: 1 };
    storage.set('cindy.mobile.keyboard-docked-height.v2', JSON.stringify({ 400: 380 }));
    render();
    emit('keyboardWillShow', {
      duration: 383,
      easing: 'keyboard',
    startCoordinates: { screenX: 0, screenY: 844, width: 390, height: 0 },
    isEventFromThisApp: true,
      endCoordinates: { screenX: 192, screenY: 500, width: 274, height: 178 },
    });
    expect(height()).toBe(342);
    await act(async () => {});
    expect(height()).toBe(380);
  });

  it('subtracts the new-page safe area once without affecting the full-window detail page', () => {
    render({ inset: 34 });
    emit('keyboardWillShow');
    expect(height()).toBe(300);
    expect(padding()).toBe('266px');
    render({ inset: 0 });
    expect(padding()).toBe('300px');
    emit('keyboardWillHide');
    expect(padding()).toBe('0px');
  });

  it('uses initial metrics only for mounting with an open keyboard, then follows frame events', () => {
    native.shown = true;
    native.metrics = keyboardEvent().endCoordinates;
    render();
    expect(height()).toBe(300);
    emit('keyboardWillChangeFrame', keyboardEvent(644));
    expect(height()).toBe(200);
  });

  it('deduplicates equal show/frame geometry instead of rescheduling the same animation', () => {
    render();
    emit('keyboardWillShow');
    emit('keyboardWillChangeFrame', keyboardEvent());
    emit('keyboardDidChangeFrame', keyboardEvent());
    emit('keyboardDidShow', keyboardEvent());
    expect(native.schedule).toHaveBeenCalledTimes(1);
    expect(native.configure).not.toHaveBeenCalled();
  });

  it('clears stale metrics when mounting between willHide and didHide', () => {
    emit('keyboardDidShow');
    emit('keyboardWillHide');
    render();
    expect(height()).toBe(300);
    emit('keyboardDidHide');
    expect(height()).toBe(0);
    expect(padding()).toBe('0px');
    expect(native.schedule).not.toHaveBeenCalled();
  });

  it('reconciles an opening keyboard whose willShow preceded mounting without replaying its animation', () => {
    emit('keyboardWillShow');
    render();
    expect(height()).toBe(0);
    emit('keyboardDidShow');
    expect(height()).toBe(300);
    expect(padding()).toBe('300px');
    expect(native.schedule).not.toHaveBeenCalled();
  });

  it('reconciles a keyboard resize whose willChangeFrame preceded mounting', () => {
    emit('keyboardDidShow');
    emit('keyboardWillChangeFrame', keyboardEvent(444, 400));
    render();
    expect(height()).toBe(300);
    emit('keyboardDidChangeFrame', keyboardEvent(444, 400));
    expect(height()).toBe(400);
    expect(native.schedule).not.toHaveBeenCalled();
  });

  it('preserves the cross-fade screenY=0 exception', async () => {
    native.crossFade.mockResolvedValue(true);
    render();
    await act(async () => {
      emit('keyboardWillShow', keyboardEvent(0, 844));
    });
    expect(height()).toBe(0);
    expect(padding()).toBe('0px');
  });

  it('ignores an old cross-fade query after a newer keyboard frame', async () => {
    let resolveCrossFade!: (value: boolean) => void;
    native.crossFade.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCrossFade = resolve;
        }),
    );
    render();
    emit('keyboardWillShow', keyboardEvent(0, 844));
    emit('keyboardWillChangeFrame', keyboardEvent(444, 400));
    await act(async () => resolveCrossFade(true));
    expect(height()).toBe(400);
  });

  it('does not flash a full-screen inset when mounting with cross-fade keyboard metrics', async () => {
    native.shown = true;
    native.metrics = keyboardEvent(0, 844).endCoordinates;
    native.crossFade.mockResolvedValue(true);
    render();
    expect(padding()).toBe('0px');
    await act(async () => {});
    expect(height()).toBe(0);
  });

  it('does not add a card animation to a zero-duration keyboard update in the same commit', () => {
    render();
    act(() => {
      for (const listener of native.listeners.get('keyboardWillShow') ?? []) {
        listener(keyboardEvent(544, 300, 0));
      }
      root.render(<Harness active />);
    });
    expect(padding()).toBe('300px');
    expect(native.configure).toHaveBeenCalledTimes(1);
    expect(native.configure).toHaveBeenCalledWith({
      duration: 0,
      update: { duration: 0, type: 'linear' },
    });
  });

  it.each([true, null])(
    'keeps geometry working without extra motion when reduce-motion is %s',
    (reducedMotion) => {
      native.reducedMotion = reducedMotion;
      render();
      render({ active: true });
      expect(native.configure).not.toHaveBeenCalled();
      emit('keyboardWillShow');
      expect(height()).toBe(300);
      expect(native.schedule).not.toHaveBeenCalled();
      expect(native.configure).toHaveBeenLastCalledWith({
        duration: 0,
        update: { duration: 0, type: 'linear' },
      });
    },
  );

  it('animates a card before keyboard events arrive, then yields to actual keyboard timing', () => {
    render();
    render({ active: true });
    expect(native.configure).toHaveBeenCalledWith(
      expect.objectContaining({ duration: motionDuration.base }),
    );
    native.configure.mockClear();
    emit('keyboardWillShow');
    render({ active: false });
    expect(native.configure).not.toHaveBeenCalled();
    emit('keyboardWillHide');
    expect(native.schedule).toHaveBeenCalledTimes(2);
  });

  it('uses the size-change token for standalone card transitions, without replaying old keyboard motion', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    render();
    emit('keyboardWillShow');
    now.mockReturnValue(2000);
    render({ active: true });
    expect(native.configure).toHaveBeenLastCalledWith(
      expect.objectContaining({ duration: motionDuration.base }),
    );
    expect(native.schedule).toHaveBeenCalledTimes(1);
  });

  it('leaves the card alone in the commit where a sheet that holds it open closes', () => {
    render();
    render({ active: true });
    expect(native.configure).toHaveBeenCalledTimes(1);
    native.configure.mockClear();
    render({ active: true, sheetOpen: true });
    render({ active: false, sheetOpen: false });
    expect(native.configure).not.toHaveBeenCalled();
    render({ active: true });
    expect(native.configure).toHaveBeenCalledTimes(1);
  });

  it('waits out any native sheet, and the moment its content is still unmounting, before animating again', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    render({ nativeSheet: true });
    render({ active: true, nativeSheet: true });
    expect(native.configure).not.toHaveBeenCalled();
    render({ active: true, nativeSheet: false });
    render({ active: false });
    expect(native.configure).not.toHaveBeenCalled();
    now.mockReturnValue(10_000 + NATIVE_MODAL_TEARDOWN_SETTLE_MS);
    render({ active: true });
    expect(native.configure).toHaveBeenCalledTimes(1);
  });

  it('preserves Android did-events and KAV height behavior without adding another keyboard inset', () => {
    native.platform.OS = 'android';
    render({ inset: 24 });
    emit('keyboardDidShow', keyboardEvent(544, 300, 0));
    expect(height()).toBe(300);
    expect(
      container
        .querySelector('[data-container="kav"]')
        ?.getAttribute('data-behavior'),
    ).toBe('height');
    expect(padding()).toBe('');
    expect(native.schedule).not.toHaveBeenCalled();
    expect(native.configure).not.toHaveBeenCalled();
    emit('keyboardDidHide');
    expect(height()).toBe(0);
    render({ active: true });
    expect(native.configure).toHaveBeenLastCalledWith(
      expect.objectContaining({ duration: motionDuration.base }),
    );
  });

  it('leaves the page height free on Android while keyboard avoidance is off', () => {
    native.platform.OS = 'android';
    const behaviorOf = (enabled: boolean) => {
      act(() => root.render(<ComposerKeyboardAvoidingView
        keyboard={{ height: 0, visible: false } as never} behavior="height" enabled={enabled} />));
      return container.querySelector('[data-container="kav"]')?.getAttribute('data-behavior');
    };
    expect([behaviorOf(true), behaviorOf(false), behaviorOf(true)]).toEqual(['height', null, 'height']);
  });

  it('mounts on web without native keyboard snapshot APIs or extra avoidance', () => {
    native.platform.OS = 'web';
    render({ inset: 34 });
    expect(height()).toBe(0);
    expect(container.querySelector('output')?.getAttribute('data-visible')).toBe('false');
    expect(container.querySelector('[data-container="kav"]')).not.toBeNull();
    expect(padding()).toBe('');
    expect(native.schedule).not.toHaveBeenCalled();
  });

  it('removes every keyboard listener on unmount', () => {
    render();
    act(() => root.render(null));
    expect(
      [...native.listeners.values()].every((listeners) => listeners.size === 0),
    ).toBe(true);
    expect(native.appStateListeners.size).toBe(0);
  });

  it('treats offscreen and empty keyboard frames as hidden instead of substituting fallback height', () => {
    render();
    for (const endCoordinates of [
      { screenX: 0, screenY: 844, width: 0, height: 0 },
      { screenX: 0, screenY: 844, width: 390, height: 300 },
      { screenX: 0, screenY: 0, width: 0, height: 0 },
    ]) {
      emit('keyboardWillShow', { ...keyboardEvent(), endCoordinates });
      expect(height()).toBe(0);
      expect(container.querySelector('output')?.getAttribute('data-visible')).toBe('false');
      emit('keyboardDidShow', { ...keyboardEvent(), endCoordinates });
      expect(height()).toBe(0);
    }
    emit('keyboardWillShow');
    expect(height()).toBe(300);
    emit('keyboardDidShow', {
      ...keyboardEvent(),
      endCoordinates: { screenX: 0, screenY: 844, width: 0, height: 0 },
    });
    expect(height()).toBe(0);
    expect(container.querySelector('output')?.getAttribute('data-visible')).toBe('false');
  });

  it('ignores keyboard events originating from another app', () => {
    render();
    const foreign = (screenY = 544, h = 300): KeyboardEvent => ({
      ...keyboardEvent(screenY, h),
      isEventFromThisApp: false,
    });
    emit('keyboardWillShow', foreign());
    emit('keyboardDidShow', foreign());
    expect(height()).toBe(0);
    emit('keyboardWillShow');
    expect(height()).toBe(300);
    emit('keyboardWillChangeFrame', foreign(444, 400));
    emit('keyboardDidChangeFrame', foreign(444, 400));
    expect(height()).toBe(300);
    emit('keyboardWillHide', foreign(844, 0));
    expect(height()).toBe(300);
    emit('keyboardDidHide', foreign(844, 0));
    expect(height()).toBe(300);
    emit('keyboardDidChangeFrame', keyboardEvent(564, 280));
    expect(height()).toBe(280);
    emit('keyboardWillHide');
    expect(height()).toBe(0);
  });

  it('ignores a stale keyboardDidShow arriving after keyboardWillHide', () => {
    render();
    emit('keyboardWillShow');
    expect(height()).toBe(300);
    emit('keyboardWillHide');
    expect(height()).toBe(0);
    emit('keyboardDidShow');
    expect(height()).toBe(0);
    emit('keyboardDidHide');
    expect(height()).toBe(0);
    emit('keyboardWillShow');
    emit('keyboardDidShow');
    expect(height()).toBe(300);
  });

  it('uses AdaptiveWindow dimensions even when useWindowDimensions lags after unfolding', () => {
    native.viewport = { width: 466, height: 678, scale: 3, fontScale: 1 };
    const duoPortrait: WindowGeometry = {
      width: 669,
      height: 951,
      insets: { top: 48, right: 0, bottom: 20, left: 0 },
      regularWidth: true,
      regularHeight: true,
      barEdge: 'none',
      regions: [{ x: 470, y: 0, width: 199, height: 48, kind: 'occlusion' }],
      reservedRegionsSupported: true,
    };
    render({ adaptive: duoPortrait });
    emit('keyboardWillShow', {
      ...keyboardEvent(),
      endCoordinates: { screenX: 0, screenY: 615, width: 669, height: 336 },
    });
    expect(height()).toBe(336);
  });

  it('reconciles stuck keyboard state when returning to foreground with no visible keyboard', () => {
    render();
    emit('keyboardWillShow');
    emit('keyboardDidShow');
    expect(height()).toBe(300);
    native.shown = false;
    native.metrics = undefined;
    act(() => {
      native.appState = 'background';
      for (const listener of native.appStateListeners) listener('background');
      native.appState = 'active';
      for (const listener of native.appStateListeners) listener('active');
    });
    expect(height()).toBe(0);
    expect(padding()).toBe('0px');
  });
});
