// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  KeyboardEvent,
  KeyboardEventName,
  KeyboardMetrics,
} from 'react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

function Harness({ active = false, inset = 0, enabled = true, sheetOpen = false, nativeSheet = false }) {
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
    // 与 RN KeyboardImpl 一致：原生缓存只由 didShow / didHide 更新。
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

// PR #6313: the screen's focus flag outlived an input removed without blur.
// Unit: exercise the production hook's scroll position, including a request
// switch before native blur. Existing geometry tests do not cover input lifetime.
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
    // Native TextInput clears its focus on unmount even when no blur bubbles.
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

  // 2026-11-12: a free-text question opened the keyboard and scrolled to the
  // end, leaving only an empty answer box on screen. Unit: the production hook
  // must stop at the answer box, and fall back to the end once the card stops
  // reporting what trails it (a card with options). No prior case passed sizes.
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
    // A short question fits above the keyboard: nothing is scrolled away.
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

  // 2026-11-01 iPhone Duo：远程桌面返回进入画中画后，iOS 把键盘坐标按另一块屏幕发来
  // （274×154 落在 466×678 右下角，或整宽却悬在屏幕中间），键盘实际仍停靠在底部，
  // 旧判定把遮挡算成 0，输入框被盖住且直到冷启动都不恢复。iPhone 没有悬浮键盘，
  // 这类坐标改用同宽度下最近一次正常的停靠高度；iPad 悬浮键盘由上面两例保持原判定。
  it('keeps the last docked height when iPhone reports an impossible keyboard frame', () => {
    // 每次弹出相隔足够久：各算一次停稳的键盘，而不是同一次键盘还在调整高度。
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
    // 冷启动后从未见过正常键盘：按窗口比例估算，而不是让键盘盖住输入框。
    emit('keyboardWillShow', corner);
    expect(height()).toBe(342);
    emit('keyboardWillHide', corner);
    // 只见过比估算矮的键盘时仍取估算，避免沿用偏矮的记录盖住输入框。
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
    // 转屏中途或换输入法时出现更矮的正常键盘，不能把沿用高度压低到盖住输入框。
    now.mockReturnValue(120_000);
    emit('keyboardWillShow', frame(650, 250));
    expect(height()).toBe(250);
    emit('keyboardWillChangeFrame', corner);
    expect(height()).toBe(380);
    emit('keyboardWillHide', corner);
    expect(height()).toBe(0);
  });

  // 2026-11-03 Duo：转屏途中 iOS 发来整宽贴底的过渡帧（横屏 308，实际 264），被记成最高值后，
  // 之后每次遇到异常坐标都把横屏输入框抬高约 44pt。转屏后短时间内的帧只用于当下，不记录。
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

  // 2026-11-16 Duo 外屏（466×678）：常用键盘 324，系统给错坐标时输入框却被抬到 417，悬在键盘上方
  // 约 93pt。模拟器同屏实测英文 290、表情 338：偶尔出现一次的高键盘被永久记成最高值。
  // 沿用高度只看最近几次停稳的键盘；先占位再定高的过渡帧算同一次，不单独占一条记录。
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
    // 刚用过高键盘：宁可略高也不盖住输入框。
    expect(liftForImpossibleFrame()).toBe(417);
    // 第三方键盘每次弹出先占位 417 再落到 324：过渡帧不算一次高键盘。
    for (let i = 0; i < 6; i += 1) show(417, 324);
    expect(liftForImpossibleFrame()).toBe(324);
    expect(JSON.parse(storage.get('cindy.mobile.keyboard-docked-height.v2') ?? '{}'))
      .toEqual({ 466: [324, 324, 324, 324, 324, 324] });
  });

  // PR #8665 review：本机记录异步读出，读完前遇到异常坐标只能先用估算；读完若记录更高，
  // 已显示的键盘占位必须重算，而不是停在估算值直到下一次键盘事件。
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
    // 聚焦进卡片态：正常过渡。
    render({ active: true });
    expect(native.configure).toHaveBeenCalledTimes(1);
    native.configure.mockClear();
    // 面板打开期间输入框失焦，卡片态由面板撑住。
    render({ active: true, sheetOpen: true });
    // 面板关闭与卡片收回落在同一轮：面板内容的卸载也在这次提交里，不能再套一层布局动画。
    render({ active: false, sheetOpen: false });
    expect(native.configure).not.toHaveBeenCalled();
    // 之后与面板无关的切换照常过渡。
    render({ active: true });
    expect(native.configure).toHaveBeenCalledTimes(1);
  });

  it('waits out any native sheet, and the moment its content is still unmounting, before animating again', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    render({ nativeSheet: true });
    // 别的面板在场时卡片翻转（例如在面板里点了别的输入框）：不配置。
    render({ active: true, nativeSheet: true });
    expect(native.configure).not.toHaveBeenCalled();
    // 面板刚收完，内容的卸载可能与下一次提交合并挂载：焦点此刻回到输入框也不配置。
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
  });
});
