// @vitest-environment jsdom
import React, { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReanimatedSwipeable, {
  SwipeDirection,
  type SwipeableMethods,
  type SwipeableProps,
} from '@/platform/ReanimatedSwipeable';

const runtime = vi.hoisted(() => ({
  rowWidth: 420,
  leftPanelWidth: 148,
  rightPanelWidth: 148,
  panConfig: null as {
    onActivate?: () => void;
    onUpdate?: (event: { translationX: number; velocityX: number }) => void;
    onDeactivate?: (event: { translationX: number; velocityX: number; canceled?: boolean }) => void;
    onFinalize?: () => void;
  } | null,
  tapConfig: null as { onActivate?: () => void } | null,
  springs: [] as Array<{ toValue: number; config?: Record<string, unknown> }>,
  timings: [] as Array<{ toValue: number; config?: Record<string, unknown> }>,
  canceled: [] as unknown[],
  sharedValueWrites: 0,
  refIndex: 0,
  assignedRefs: new WeakMap<object, 'left' | 'leftWrapper' | 'right'>(),
}));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  StyleSheet: {
    absoluteFill: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
    create: (value: unknown) => value,
  },
  View: ({ children, onLayout }: { children?: React.ReactNode; onLayout?: (e: { nativeEvent: { layout: { width: number } } }) => void }) => {
    const width = runtime.rowWidth;
    React.useLayoutEffect(() => {
      onLayout?.({ nativeEvent: { layout: { width } } });
    }, [onLayout, width]);
    return <div>{children}</div>;
  },
}));

vi.mock('react-native-gesture-handler', () => ({
  GestureDetector: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  usePanGesture: (config: typeof runtime.panConfig) => {
    runtime.panConfig = config;
    return { kind: 'pan', config };
  },
  useTapGesture: (config: typeof runtime.tapConfig) => {
    runtime.tapConfig = config;
    return { kind: 'tap', config };
  },
}));

vi.mock('react-native-reanimated', async () => {
  const { forwardRef, useLayoutEffect, useRef } = await import('react');
  const AnimatedView = forwardRef(
    (
      {
        children,
        onLayout,
      }: {
        children?: React.ReactNode;
        onLayout?: (e: { nativeEvent: { layout: { width: number } } }) => void;
      },
      _ref,
    ) => {
      const width = runtime.rowWidth;
      useLayoutEffect(() => {
        onLayout?.({ nativeEvent: { layout: { width } } });
      }, [onLayout, width]);
      return <div>{children}</div>;
    },
  );
  return {
    default: { View: AnimatedView },
    Easing: { bezier: () => (t: number) => t },
    ReduceMotion: { System: 'system' },
    cancelAnimation: (sv: unknown) => {
      runtime.canceled.push(sv);
    },
    isSharedValue: () => false,
    useSharedValue: <T,>(initial: T) => {
      const box = useRef<{ value: T } | null>(null);
      if (!box.current) {
        let current = initial;
        box.current = {
          get value() {
            return current;
          },
          set value(next: T) {
            runtime.sharedValueWrites += 1;
            current = next;
          },
        };
      }
      return box.current;
    },
    useAnimatedRef: () => {
      const ref = useRef<object | null>(null);
      if (!runtime.assignedRefs.has(ref)) {
        const roles = ['left', 'leftWrapper', 'right'] as const;
        runtime.assignedRefs.set(ref, roles[runtime.refIndex % 3]);
        runtime.refIndex += 1;
      }
      return ref;
    },
    measure: (ref: object) => {
      const role = runtime.assignedRefs.get(ref);
      if (role === 'leftWrapper') return { pageX: 0 };
      if (role === 'left') return { pageX: runtime.leftPanelWidth };
      if (role === 'right') return { pageX: runtime.rowWidth - runtime.rightPanelWidth };
      return { pageX: 0 };
    },
    useAnimatedStyle: () => ({}),
    interpolate: (x: number, input: number[], output: number[]) => {
      if (x <= input[0]) {
        const slope = (output[1] - output[0]) / (input[1] - input[0]);
        return output[0] + (x - input[0]) * slope;
      }
      const last = input.length - 1;
      if (x >= input[last]) {
        const slope = (output[last] - output[last - 1]) / (input[last] - input[last - 1]);
        return output[last] + (x - input[last]) * slope;
      }
      for (let i = 0; i < last; i += 1) {
        if (x >= input[i] && x <= input[i + 1]) {
          const t = (x - input[i]) / (input[i + 1] - input[i]);
          return output[i] + t * (output[i + 1] - output[i]);
        }
      }
      return output[0];
    },
    withSpring: (toValue: number, config?: Record<string, unknown>, cb?: (finished: boolean) => void) => {
      runtime.springs.push({ toValue, config });
      cb?.(true);
      return toValue;
    },
    withTiming: (toValue: number, config?: Record<string, unknown>) => {
      runtime.timings.push({ toValue, config });
      return toValue;
    },
  };
});

vi.mock('react-native-worklets', () => ({
  isWorkletRuntime: () => true,
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
  scheduleOnUI: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  runtime.rowWidth = 420;
  runtime.leftPanelWidth = 148;
  runtime.rightPanelWidth = 148;
  runtime.panConfig = null;
  runtime.tapConfig = null;
  runtime.springs = [];
  runtime.timings = [];
  runtime.canceled = [];
  runtime.sharedValueWrites = 0;
  runtime.refIndex = 0;
  runtime.assignedRefs = new WeakMap();
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
});

describe('ReanimatedSwipeable UI-thread full swipe', () => {
  it('commits full left swipe synchronously on the UI thread with slideOut and zero snap-back spring', () => {
    const onFullSwipe = vi.fn();
    const onWillOpen = vi.fn();
    const committed = { value: false };
    const captured: {
      translation: { value: number } | null;
      rightProgress: { value: number } | null;
    } = { translation: null, rightProgress: null };

    const props: SwipeableProps = {
      fullSwipeCommitted: committed as never,
      fullSwipeLeftThreshold: 231,
      fullSwipeLeftExit: 'slideOut',
      fullSwipeExitDuration: 180,
      fullSwipeExitOverhang: 12,
      onSwipeableFullSwipe: onFullSwipe,
      onSwipeableWillOpen: onWillOpen,
      renderLeftActions: () => <div>left</div>,
      renderRightActions: (progress, translation) => {
        captured.rightProgress = progress;
        captured.translation = translation;
        return <div>right</div>;
      },
      children: <div>row</div>,
    };

    act(() => root.render(<ReanimatedSwipeable {...props} />));

    // Simulate a fast flick where onUpdate stopped at -215 but release carried -250 at -1200pt/s.
    act(() => {
      runtime.panConfig?.onActivate?.();
      runtime.panConfig?.onUpdate?.({ translationX: -215, velocityX: -1200 });
      runtime.panConfig?.onDeactivate?.({ translationX: -250, velocityX: -1200 });
      runtime.panConfig?.onFinalize?.();
    });

    expect(onFullSwipe).toHaveBeenCalledExactlyOnceWith(SwipeDirection.LEFT);
    expect(onWillOpen).not.toHaveBeenCalled();
    // Never starts the backward snap spring toward -148.
    expect(runtime.springs).toEqual([]);
    // Locks full-swipe pill state and sweeps off-screen (-420 - 12 = -432) immediately.
    expect(committed.value).toBe(true);
    expect(captured.translation?.value).toBe(-432);
    expect(captured.rightProgress?.value).toBe(1);
    expect(runtime.timings).toEqual([
      { toValue: -432, config: expect.objectContaining({ duration: 180 }) },
    ]);
  });

  it('commits full right swipe synchronously on the UI thread with immediate close and zero +148 spring', () => {
    const onFullSwipe = vi.fn();
    const onWillOpen = vi.fn();
    const onWillClose = vi.fn();
    const onClose = vi.fn();
    const captured: { translation: { value: number } | null } = { translation: null };

    act(() =>
      root.render(
        <ReanimatedSwipeable
          fullSwipeRightThreshold={231}
          fullSwipeRightExit="close"
          onSwipeableFullSwipe={onFullSwipe}
          onSwipeableWillOpen={onWillOpen}
          onSwipeableWillClose={onWillClose}
          onSwipeableClose={onClose}
          renderLeftActions={(_progress, translation) => {
            captured.translation = translation;
            return <div>left</div>;
          }}
          renderRightActions={() => <div>right</div>}
        >
          <div>row</div>
        </ReanimatedSwipeable>,
      ),
    );

    act(() => {
      runtime.panConfig?.onActivate?.();
      runtime.panConfig?.onUpdate?.({ translationX: 260, velocityX: 900 });
      runtime.panConfig?.onDeactivate?.({ translationX: 280, velocityX: 900 });
      runtime.panConfig?.onFinalize?.();
    });

    expect(onFullSwipe).toHaveBeenCalledExactlyOnceWith(SwipeDirection.RIGHT);
    expect(onWillOpen).not.toHaveBeenCalled();
    expect(onWillClose).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(captured.translation?.value).toBe(0);
    // Spring target is 0 (close), never +148.
    expect(runtime.springs[0]?.toValue).toBe(0);
  });

  it('passes pre-spring releaseTranslation on partial open and never fires full swipe when pulled back or canceled', () => {
    const onFullSwipe = vi.fn();
    const onWillOpen = vi.fn();
    const committed = { value: false };

    act(() =>
      root.render(
        <ReanimatedSwipeable
          fullSwipeCommitted={committed as never}
          fullSwipeLeftThreshold={231}
          fullSwipeLeftExit="slideOut"
          onSwipeableFullSwipe={onFullSwipe}
          onSwipeableWillOpen={onWillOpen}
          renderLeftActions={() => <div>left</div>}
          renderRightActions={() => <div>right</div>}
        >
          <div>row</div>
        </ReanimatedSwipeable>,
      ),
    );

    // Drag past threshold then pull back to -190 before releasing -> normal panel open.
    act(() => {
      runtime.panConfig?.onActivate?.();
      runtime.panConfig?.onUpdate?.({ translationX: -260, velocityX: -300 });
      runtime.panConfig?.onUpdate?.({ translationX: -190, velocityX: 200 });
      runtime.panConfig?.onDeactivate?.({ translationX: -190, velocityX: 200 });
    });

    expect(onFullSwipe).not.toHaveBeenCalled();
    expect(committed.value).toBe(false);
    expect(onWillOpen).toHaveBeenCalledWith(SwipeDirection.LEFT, -190);
    expect(runtime.springs[0]?.toValue).toBe(-148);

    // System-canceled drag past threshold must not trigger full swipe.
    onWillOpen.mockClear();
    runtime.springs = [];
    act(() => {
      runtime.panConfig?.onActivate?.();
      runtime.panConfig?.onUpdate?.({ translationX: -280, velocityX: -500 });
      runtime.panConfig?.onDeactivate?.({ translationX: -280, velocityX: -500, canceled: true });
    });
    expect(onFullSwipe).not.toHaveBeenCalled();
    expect(committed.value).toBe(false);
    expect(runtime.springs[0]?.toValue).toBe(0);
  });

  it('clears fullSwipeCommitted and right progress on close() and reset()', () => {
    const ref = createRef<SwipeableMethods>();
    const committed = { value: false };
    const captured: {
      rightProgress: { value: number } | null;
      translation: { value: number } | null;
    } = { rightProgress: null, translation: null };

    act(() =>
      root.render(
        <ReanimatedSwipeable
          ref={ref}
          fullSwipeCommitted={committed as never}
          fullSwipeLeftThreshold={231}
          fullSwipeLeftExit="slideOut"
          onSwipeableFullSwipe={vi.fn()}
          renderRightActions={(progress, translation) => {
            captured.rightProgress = progress;
            captured.translation = translation;
            return <div>right</div>;
          }}
        >
          <div>row</div>
        </ReanimatedSwipeable>,
      ),
    );

    act(() => {
      runtime.panConfig?.onActivate?.();
      runtime.panConfig?.onDeactivate?.({ translationX: -280, velocityX: -600 });
    });
    expect(committed.value).toBe(true);
    expect(captured.rightProgress?.value).toBe(1);

    // Rollback via close() clears committed state and returns to 0.
    act(() => ref.current?.close());
    expect(committed.value).toBe(false);
    expect(captured.translation?.value).toBe(0);

    // Trigger again, then verify reset() clears committed state AND right progress.
    act(() => {
      runtime.panConfig?.onActivate?.();
      runtime.panConfig?.onDeactivate?.({ translationX: -280, velocityX: -600 });
    });
    expect(committed.value).toBe(true);
    expect(captured.rightProgress?.value).toBe(1);

    act(() => ref.current?.reset());
    expect(committed.value).toBe(false);
    expect(captured.rightProgress?.value).toBe(0);
    expect(captured.translation?.value).toBe(0);
  });

  it('skips no-op SharedValue writes on mount and when action render callbacks change identity without config changes', () => {
    act(() =>
      root.render(
        <ReanimatedSwipeable
          fullSwipeLeftThreshold={231}
          fullSwipeRightThreshold={231}
          fullSwipeLeftExit="slideOut"
          fullSwipeRightExit="close"
          renderLeftActions={() => <div>left-1</div>}
          renderRightActions={() => <div>right-1</div>}
        >
          <div>row</div>
        </ReanimatedSwipeable>,
      ),
    );
    // Only onRowLayout writes rowWidth on initial mount; config SharedValues start initialized.
    expect(runtime.sharedValueWrites).toBe(1);

    runtime.sharedValueWrites = 0;
    act(() =>
      root.render(
        <ReanimatedSwipeable
          fullSwipeLeftThreshold={231}
          fullSwipeRightThreshold={231}
          fullSwipeLeftExit="slideOut"
          fullSwipeRightExit="close"
          renderLeftActions={() => <div>left-2</div>}
          renderRightActions={() => <div>right-2</div>}
        >
          <div>row</div>
        </ReanimatedSwipeable>,
      ),
    );
    expect(runtime.sharedValueWrites).toBe(0);

    // Changing an actual config value writes only that SharedValue.
    act(() =>
      root.render(
        <ReanimatedSwipeable
          fullSwipeLeftThreshold={260}
          fullSwipeRightThreshold={231}
          fullSwipeLeftExit="slideOut"
          fullSwipeRightExit="close"
          renderLeftActions={() => <div>left-3</div>}
          renderRightActions={() => <div>right-3</div>}
        >
          <div>row</div>
        </ReanimatedSwipeable>,
      ),
    );
    expect(runtime.sharedValueWrites).toBe(1);
  });

  it('matches WYSIWYG armed state with 12pt disarm hysteresis: commits on touch-up jitter while armed and cancels once pulled back past the hysteresis band', () => {
    const ref = createRef<SwipeableMethods>();
    const onFullSwipe = vi.fn();
    const onWillOpen = vi.fn();
    const committed = { value: false };
    act(() =>
      root.render(
        <ReanimatedSwipeable
          ref={ref}
          fullSwipeLeftThreshold={248}
          fullSwipeRightThreshold={248}
          fullSwipeDisarmHysteresis={12}
          fullSwipeLeftExit="slideOut"
          fullSwipeRightExit="close"
          fullSwipeCommitted={committed as never}
          onSwipeableFullSwipe={onFullSwipe}
          onSwipeableWillOpen={onWillOpen}
          renderLeftActions={() => <div>left</div>}
          renderRightActions={() => <div>right</div>}
        >
          <div>row</div>
        </ReanimatedSwipeable>,
      ),
    );

    // Dragging only to -240 without ever reaching 248 never arms or commits.
    act(() => {
      runtime.panConfig?.onActivate?.();
      runtime.panConfig?.onUpdate?.({ translationX: -240, velocityX: -200 });
      runtime.panConfig?.onDeactivate?.({ translationX: -240, velocityX: -200 });
    });
    expect(onFullSwipe).not.toHaveBeenCalled();
    expect(committed.value).toBe(false);

    // Once armed at -248, slight fingertip roll-off on lift (-240, velocityX +400)
    // stays inside the 12pt hysteresis band (>= 236) where the label is still visible -> commits!
    act(() => ref.current?.reset());
    onWillOpen.mockClear();
    runtime.timings = [];
    act(() => {
      runtime.panConfig?.onActivate?.();
      runtime.panConfig?.onUpdate?.({ translationX: -248, velocityX: -120 });
      runtime.panConfig?.onDeactivate?.({ translationX: -240, velocityX: 400 });
    });
    expect(onFullSwipe).toHaveBeenCalledExactlyOnceWith(SwipeDirection.LEFT);
    expect(committed.value).toBe(true);
    expect(onWillOpen).not.toHaveBeenCalled();

    // Same hysteresis protection for right full-swipe (+248 -> lift at +240, velocityX -400).
    act(() => ref.current?.reset());
    onFullSwipe.mockClear();
    onWillOpen.mockClear();
    act(() => {
      runtime.panConfig?.onActivate?.();
      runtime.panConfig?.onUpdate?.({ translationX: 248, velocityX: 120 });
      runtime.panConfig?.onDeactivate?.({ translationX: 240, velocityX: -400 });
    });
    expect(onFullSwipe).toHaveBeenCalledExactlyOnceWith(SwipeDirection.RIGHT);
    expect(onWillOpen).not.toHaveBeenCalled();

    // Pulling back past the 12pt hysteresis band (-260 -> -234 < 236) disarms cleanly and settles at panel.
    act(() => ref.current?.reset());
    onFullSwipe.mockClear();
    onWillOpen.mockClear();
    runtime.springs = [];
    runtime.timings = [];
    act(() => {
      runtime.panConfig?.onActivate?.();
      runtime.panConfig?.onUpdate?.({ translationX: -260, velocityX: -200 });
      runtime.panConfig?.onUpdate?.({ translationX: -234, velocityX: 300 });
      runtime.panConfig?.onDeactivate?.({ translationX: -234, velocityX: 300 });
    });
    expect(onFullSwipe).not.toHaveBeenCalled();
    expect(committed.value).toBe(false);
    expect(runtime.timings).toEqual([]);
    expect(runtime.springs.some((s) => s.toValue === -148)).toBe(true);
    expect(onWillOpen).toHaveBeenCalledWith(SwipeDirection.LEFT, -234);
  });

  it('scales slideOut exit duration smoothly up to 240ms on wide iPad rows', () => {
    runtime.rowWidth = 1366;
    const onFullSwipe = vi.fn();
    act(() =>
      root.render(
        <ReanimatedSwipeable
          fullSwipeLeftThreshold={248}
          fullSwipeLeftExit="slideOut"
          onSwipeableFullSwipe={onFullSwipe}
          renderRightActions={() => <div>right</div>}
        >
          <div>row</div>
        </ReanimatedSwipeable>,
      ),
    );

    act(() => {
      runtime.panConfig?.onActivate?.();
      runtime.panConfig?.onUpdate?.({ translationX: -250, velocityX: -300 });
      runtime.panConfig?.onDeactivate?.({ translationX: -250, velocityX: -300 });
    });
    expect(onFullSwipe).toHaveBeenCalledWith(SwipeDirection.LEFT);
    expect(runtime.timings).toHaveLength(1);
    expect(runtime.timings[0]?.toValue).toBe(-(1366 + 12));
    expect(runtime.timings[0]?.config?.duration).toBe(240);
  });

  it('holds the row in place at releaseOffset without stretching full width when fullSwipeLeftExit is hold', () => {
    runtime.rowWidth = 1024;
    const ref = createRef<SwipeableMethods>();
    const onFullSwipe = vi.fn();
    const onWillOpen = vi.fn();
    const committed = { value: false };
    const captured: { translation: { value: number } | null } = { translation: null };

    act(() =>
      root.render(
        <ReanimatedSwipeable
          ref={ref}
          fullSwipeLeftThreshold={248}
          fullSwipeLeftExit="hold"
          fullSwipeCommitted={committed as never}
          onSwipeableFullSwipe={onFullSwipe}
          onSwipeableWillOpen={onWillOpen}
          renderRightActions={(_progress, translation) => {
            captured.translation = translation;
            return <div>right</div>;
          }}
        >
          <div>row</div>
        </ReanimatedSwipeable>,
      ),
    );

    act(() => {
      runtime.panConfig?.onActivate?.();
      runtime.panConfig?.onUpdate?.({ translationX: -252, velocityX: -200 });
      runtime.panConfig?.onDeactivate?.({ translationX: -252, velocityX: -200 });
    });

    expect(onFullSwipe).toHaveBeenCalledExactlyOnceWith(SwipeDirection.LEFT);
    expect(onWillOpen).not.toHaveBeenCalled();
    expect(committed.value).toBe(true);
    // Stays in place at -252: no full-row slideOut timing and no snap-back spring.
    expect(captured.translation?.value).toBe(-252);
    expect(runtime.timings).toEqual([]);
    expect(runtime.springs).toEqual([]);

    // Nudging the held row (even rightward) while an async action is settling must
    // neither clear `committed` nor fire `onSwipeableFullSwipe` a second time.
    act(() => {
      runtime.panConfig?.onActivate?.();
      runtime.panConfig?.onUpdate?.({ translationX: 10, velocityX: 60 });
      runtime.panConfig?.onDeactivate?.({ translationX: 10, velocityX: 60 });
      runtime.panConfig?.onFinalize?.();
    });
    expect(onFullSwipe).toHaveBeenCalledOnce();
    expect(committed.value).toBe(true);
    expect(captured.translation?.value).toBe(-252);

    // Rollback or non-removing actions can still close cleanly from the held offset,
    // after which normal dragging works again.
    act(() => ref.current?.close());
    expect(committed.value).toBe(false);
    expect(runtime.springs.some((s) => s.toValue === 0)).toBe(true);

    act(() => {
      runtime.panConfig?.onActivate?.();
      runtime.panConfig?.onUpdate?.({ translationX: -252, velocityX: -120 });
      runtime.panConfig?.onDeactivate?.({ translationX: -252, velocityX: -120 });
      runtime.panConfig?.onFinalize?.();
    });
    expect(onFullSwipe).toHaveBeenCalledTimes(2);
  });
});
