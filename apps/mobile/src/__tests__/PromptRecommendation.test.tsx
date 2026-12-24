// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PromptRecommendation } from '@/session/PromptRecommendation';

const mocks = vi.hoisted(() => ({
  handlers: {} as Record<string, (...args: any[]) => void>,
  button: {} as Record<string, any>,
  onLayout: null as ((event: { nativeEvent: { layout: { width: number } } }) => void) | null,
  onTextLayout: null as ((event: { nativeEvent: { lines: unknown[] } }) => void) | null,
  reduceMotion: false as boolean | null,
  timings: [] as Array<{ duration: number }>,
  x: null as { value: number } | null,
  deferAnimation: false,
  pendingAnimation: null as ((finished: boolean) => void) | null,
}));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  return {
    Pressable: (props: any) => {
      if (props.testID === 'session.promptRecommendationAction') mocks.button = props;
      return createElement('button', { onClick: props.onPress, 'data-testid': props.testID }, props.children);
    },
    View: (props: any) => {
      if (props.onLayout) mocks.onLayout = props.onLayout;
      return createElement('div', {}, props.children);
    },
    ScrollView: (props: any) => createElement('div', {
      'data-testid': props.testID,
      'data-scroll-view': true,
      'data-keyboard-dismiss-mode': props.keyboardDismissMode,
      'data-keyboard-persist-taps': props.keyboardShouldPersistTaps,
      'data-nested-scroll': props.nestedScrollEnabled,
    }, props.children),
    StyleSheet: { create: (value: any) => value, hairlineWidth: 1 },
    useWindowDimensions: () => ({ width: 390 }),
  };
});
vi.mock('@/components/AppText', async () => {
  const { createElement } = await import('react');
  return {
    Text: (props: any) => {
      if (props.accessibilityElementsHidden) mocks.onTextLayout = props.onTextLayout;
      return createElement('span', {
        'aria-hidden': props.accessibilityElementsHidden,
        'data-lines': props.numberOfLines,
      }, props.children);
    },
  };
});
vi.mock('lucide-react-native', () => ({
  Sparkles: () => createElement('i', { 'data-icon': 'sparkles' }),
  ArrowDownRight: () => createElement('i', { 'data-icon': 'arrow-down-right' }),
  ChevronDown: () => createElement('i', { 'data-icon': 'chevron-down' }),
  ChevronUp: () => createElement('i', { 'data-icon': 'chevron-up' }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('expo-glass-effect', async () => {
  const { createElement } = await import('react');
  return { GlassView: (props: any) => createElement('div', {}, props.children) };
});
vi.mock('@/session/useLiquidGlassAvailable', () => ({ useLiquidGlassAvailable: () => true }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => mocks.reduceMotion }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ mode: 'light', colors: {} }),
  useThemedStyles: (make: any) => make({}),
}));
vi.mock('react-native-worklets', () => ({ scheduleOnRN: (fn: () => void) => fn() }));
vi.mock('react-native-reanimated', async () => {
  const { createElement, useRef } = await import('react');
  return {
    default: { View: (props: any) => createElement('div', {}, props.children) },
    Easing: { bezier: () => undefined },
    cancelAnimation: vi.fn(() => {
      const pending = mocks.pendingAnimation;
      mocks.pendingAnimation = null;
      pending?.(false);
    }),
    useAnimatedStyle: (fn: () => any) => fn(),
    useSharedValue: (initial: any) => {
      const ref = useRef({ value: initial });
      if (mocks.x === null) mocks.x = ref.current;
      return ref.current;
    },
    withTiming: (value: number, config: { duration: number }, done?: (finished: boolean) => void) => {
      mocks.timings.push(config);
      if (mocks.deferAnimation) mocks.pendingAnimation = done ?? null;
      else done?.(true);
      return value;
    },
  };
});
vi.mock('@/platform/gestureHandler', () => ({
  GestureDetector: ({ children }: any) => children,
  Gesture: { Pan: () => {
    const builder: Record<string, any> = {};
    for (const name of ['activeOffsetX', 'failOffsetY', 'onStart', 'onUpdate', 'onEnd', 'onFinalize']) {
      builder[name] = (value: any) => { mocks.handlers[name] = value; return builder; };
    }
    return builder;
  } },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLDivElement;
const onAccept = vi.fn();
const onDismiss = vi.fn();
async function render() {
  await act(async () => root.render(createElement(PromptRecommendation, { prompt: 'Continue work', onAccept, onDismiss })));
}
beforeEach(() => {
  vi.clearAllMocks(); mocks.x = null; mocks.timings = []; mocks.reduceMotion = false;
  mocks.deferAnimation = false; mocks.pendingAnimation = null;
  mocks.onLayout = null; mocks.onTextLayout = null;
  container = document.createElement('div'); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); });
function swipe(dx: number, velocityX: number, cancelled = false) {
  mocks.handlers.onStart();
  mocks.handlers.onUpdate({ translationX: dx });
  mocks.handlers.onEnd({ velocityX }, !cancelled);
  mocks.handlers.onFinalize();
}

it.each([
  ['继续跟进 PR #4670', '#4670', '继续跟进'],
  ['继续跟进 PR #4670', '#4671', '继续跟进 PR #4670'],
  ['跟进 MR !57', '!57', '跟进'],
  ['跟进 PR #4670 并通知我', '#4670', '跟进 PR #4670 并通知我'],
])('only shortens the visible suggestion for a matching adjacent reference (%s, %s)', async (prompt, relatedNumber, preview) => {
  await act(async () => root.render(createElement(PromptRecommendation, { prompt, inline: true, relatedNumber, onAccept, onDismiss })));
  expect(container.querySelector('button [data-icon="arrow-down-right"]')).not.toBeNull();
  const action = container.querySelector('button[data-testid="session.promptRecommendationAction"]');
  expect(action?.querySelector('span:not([aria-hidden="true"])')?.textContent).toBe(preview);
  expect(mocks.button.accessibilityLabel).toBe(prompt);
  await act(async () => container.querySelector('button')!.click());
  expect(onAccept).toHaveBeenCalledOnce();
});

it('tap accepts without dismissing, with a separate accessible dismiss action', async () => {
  await render();
  expect(container.querySelector('button [data-icon="sparkles"]')).not.toBeNull();
  await act(async () => container.querySelector('button')!.click());
  expect(onAccept).toHaveBeenCalledOnce(); expect(onDismiss).not.toHaveBeenCalled();
  mocks.button.onAccessibilityAction({ nativeEvent: { actionName: 'dismiss' } });
  expect(onDismiss).toHaveBeenCalledOnce();
});

it.each([-1, 1])('dismisses a long swipe in direction %s and ignores a following tap', async (direction) => {
  await render(); swipe(direction * 110, 0);
  expect(onDismiss).toHaveBeenCalledOnce();
  expect(mocks.x!.value).toBe(direction * 390);
  mocks.button.onPress(); expect(onAccept).not.toHaveBeenCalled();
});

it('preserves a committed swipe when hiding cancels the exit animation', async () => {
  mocks.deferAnimation = true;
  await render(); swipe(110, 0);
  expect(onDismiss).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  expect(onDismiss).toHaveBeenCalledOnce();
  await render();
  expect(onDismiss).toHaveBeenCalledOnce();
});

it('accepts a short fast flick but returns a short slow swipe and a cancelled drag', async () => {
  await render(); swipe(20, 0);
  expect(onDismiss).not.toHaveBeenCalled(); expect(mocks.x!.value).toBe(0);
  swipe(120, 800, true);
  expect(onDismiss).not.toHaveBeenCalled(); expect(mocks.x!.value).toBe(0);
  swipe(-30, -800); expect(onDismiss).toHaveBeenCalledOnce();
});

it.each([true, null])('does not animate dismissal when reduced motion is %s', async (preference) => {
  mocks.reduceMotion = preference; await render(); swipe(120, 0);
  expect(onDismiss).toHaveBeenCalledOnce();
  expect(mocks.timings.at(-1)?.duration).toBe(0);
});

it.each([false, true])('previews long suggestions without accepting or dismissing them (inline=%s)', async (inline) => {
  const prompt = 'Review the latest changes, summarize the remaining risks, and suggest the next concrete step before starting work on the next task.';
  const show = (text: string) => act(async () => {
    root.render(createElement(PromptRecommendation, { prompt: text, inline, onAccept, onDismiss }));
  });
  const control = (id: string) => container.querySelector<HTMLButtonElement>(`button[data-testid="session.promptRecommendation${id}"]`);
  const compact = () => control('Action')?.querySelector('span[data-lines="1"]:not([aria-hidden="true"])');
  const fullPreview = () => container.querySelector('[data-testid="session.promptRecommendationPreview"][data-scroll-view="true"]');

  await show(prompt);
  expect(compact()?.textContent).toBe(prompt);
  expect(control('Expand')).not.toBeNull();
  await act(async () => control('Expand')!.click());
  const scrollView = fullPreview();
  expect(scrollView?.querySelector('span:not([aria-hidden="true"])')?.textContent).toBe(prompt);
  expect(scrollView?.querySelector('span[data-lines]')).toBeNull();
  expect(scrollView?.getAttribute('data-keyboard-dismiss-mode')).toBe('none');
  expect(scrollView?.getAttribute('data-keyboard-persist-taps')).toBe('always');
  expect(scrollView?.getAttribute('data-nested-scroll')).toBe('true');
  expect(onAccept).not.toHaveBeenCalled();
  expect(onDismiss).not.toHaveBeenCalled();

  await act(async () => control('Expand')!.click());
  expect(compact()?.textContent).toBe(prompt);
  expect(fullPreview()).toBeNull();
  const visibleText = container.querySelectorAll('span:not([aria-hidden="true"])');
  expect(Array.from(visibleText, (text) => text.textContent)).toEqual([prompt]);
  expect(onAccept).not.toHaveBeenCalled();
  expect(onDismiss).not.toHaveBeenCalled();
  await act(async () => control('Expand')!.click());
  await show('Continue with the next task');
  expect(compact()?.textContent).toBe('Continue with the next task');
  expect(fullPreview()).toBeNull();
  expect(container.textContent).not.toContain(prompt);
  expect(onAccept).not.toHaveBeenCalled();
  await act(async () => control('Action')!.click());
  expect(onAccept).toHaveBeenCalledOnce();
});

it.each([[1, false], [2, true]] as const)(
  'offers a short suggestion preview when measured text wraps (%i lines)',
  async (lineCount, canExpand) => {
    await render();
    const expand = () => container.querySelector('[data-testid="session.promptRecommendationExpand"]');
    expect(expand()).toBeNull();
    expect(mocks.onTextLayout).toBeNull();
    expect(mocks.onLayout).toBeTypeOf('function');
    await act(async () => {
      mocks.onLayout!({ nativeEvent: { layout: { width: 180 } } });
    });
    expect(mocks.onTextLayout).toBeTypeOf('function');
    await act(async () => {
      mocks.onTextLayout!({ nativeEvent: { lines: Array.from({ length: lineCount }, () => ({})) } });
    });
    expect(expand() !== null).toBe(canExpand);
  },
);
