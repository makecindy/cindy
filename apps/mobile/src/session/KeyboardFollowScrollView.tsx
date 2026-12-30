import { useCallback, useEffect, useLayoutEffect, useRef, type Ref } from 'react';
import {
  StyleSheet,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
  type ScrollViewProps,
  type ViewInstance,
} from 'react-native';
import Reanimated, {
  measure, runOnJS, runOnUI, scrollTo, useAnimatedReaction, useAnimatedRef, useAnimatedStyle, useScrollOffset,
  useSharedValue, withTiming,
} from 'react-native-reanimated';
import { motionDuration } from '@/theme/tokens';
import type { ChatKeyboardFollow } from '@/session/chatKeyboardFollow';
import { ComposerPullThroughScrollView, type ComposerPullThroughBridge } from '@/session/composerPullThrough';
import { MOBILE_ANCHOR_VERIFY_TOLERANCE } from '@/session/messageScroll';
import { keyboardListLift, leaveKeyboardList, seekKeyboardList } from '@/session/keyboardListPosition';

type ScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;
type ScrollHandler = ((event: ScrollEvent) => void) | undefined;

const PADDING_COMMIT_FRAMES = 12;
const SCROLL_COMMIT_FRAMES = 4;

export function KeyboardFollowScrollView({ keyboard, bridge, ref, ...props }: ScrollViewProps & {
  keyboard: ChatKeyboardFollow;
  bridge: ComposerPullThroughBridge;
  ref?: Ref<ScrollViewInstance>;
}) {
  const { height: keyboardHeight, settled, followsLatest, bottomAligned, emptyBelow, contentTop, listResized } = keyboard;
  const scrollRef = useAnimatedRef<ScrollViewInstance>();
  const contentRef = useAnimatedRef<ViewInstance>();
  const nativeOffset = useScrollOffset(scrollRef);
  const lift = useSharedValue(0);
  const cap = useSharedValue(0);
  const open = useSharedValue(0);
  const trimmed = useSharedValue(0);
  const leaving = useSharedValue(false);
  const contentPadding = Number(StyleSheet.flatten(props.contentContainerStyle)?.paddingTop ?? 0);
  const paddingTop = useSharedValue(contentPadding);
  useLayoutEffect(() => { paddingTop.value = contentPadding; }, [contentPadding, paddingTop]);
  const latest = useRef(props);
  latest.current = props;
  const forwardedRef = useRef(ref);
  forwardedRef.current = ref;
  const seen = useRef({ width: 0, height: 0, contentWidth: 0, contentHeight: 0, offset: 0, open: 0, shift: 0 });

  const reported = (event: ScrollEvent): ScrollEvent => {
    const { height, open: covered, shift } = seen.current;
    const { nativeEvent } = event;
    seen.current.offset = nativeEvent.contentOffset.y;
    if (covered === 0 && Math.abs(nativeEvent.layoutMeasurement.height - height) <= 1) return event;
    return {
      ...event,
      nativeEvent: {
        ...nativeEvent,
        contentOffset: { ...nativeEvent.contentOffset, y: nativeEvent.contentOffset.y + shift },
        layoutMeasurement: { ...nativeEvent.layoutMeasurement, height: height - covered },
      },
    };
  };
  const forward = (handler: 'onScroll' | 'onScrollBeginDrag' | 'onScrollEndDrag' | 'onMomentumScrollBegin' | 'onMomentumScrollEnd') =>
    (event: ScrollEvent) => (latest.current[handler] as ScrollHandler)?.(reported(event));

  const reportLayout = useCallback(() => {
    const { width, height, open: covered } = seen.current;
    latest.current.onLayout?.({ nativeEvent: { layout: { x: 0, y: 0, width, height: height - covered } } } as LayoutChangeEvent);
  }, []);
  const reportPosition = useCallback((offset: number, shift: number) => {
    const view = seen.current;
    view.offset = offset;
    view.shift = shift;
    (latest.current.onScroll as ScrollHandler)?.({
      nativeEvent: {
        contentInset: { top: 0, left: 0, bottom: 0, right: 0 },
        contentOffset: { x: 0, y: offset + shift },
        contentSize: { width: view.contentWidth, height: view.contentHeight },
        layoutMeasurement: { width: view.width, height: view.height - view.open },
        zoomScale: 1,
      },
    } as ScrollEvent);
  }, []);
  const reportKeyboard = useCallback((covered: number, offset: number, shift: number) => {
    const view = seen.current;
    const resized = view.open !== covered;
    view.open = covered;
    view.shift = shift;
    listResized.current = covered > 0;
    if (view.height <= 0) return;
    if (resized) reportLayout();
    reportPosition(offset, shift);
  }, [listResized, reportLayout, reportPosition]);
  const moveShift = useCallback((shift: number) => { seen.current.shift = shift; }, []);
  useEffect(() => () => { listResized.current = false; }, [listResized]);

  const read = useCallback(() => {
    'worklet';
    const view = measure(scrollRef);
    const content = measure(contentRef);
    if (!view || !content || view.height <= 0) return null;
    const top = bottomAligned.value ? measure(contentTop) : null;
    return {
      offset: Math.max(0, view.pageY - content.pageY),
      content: content.height,
      viewport: view.height + trimmed.value,
      gap: top ? Math.max(0, top.pageY - content.pageY - paddingTop.value) : 0,
    };
  }, [bottomAligned, contentRef, contentTop, paddingTop, scrollRef, trimmed]);

  const trim = useCallback((height: number) => {
    'worklet';
    const at = read();
    if (!at || open.value !== height) return;
    lift.value = Math.max(0, lift.value - at.gap);
    cap.value = lift.value;
    trimmed.value = height;
    runOnJS(reportKeyboard)(height, at.offset, lift.value);
  }, [cap, lift, open, read, reportKeyboard, trimmed]);

  const follow = useCallback(() => {
    'worklet';
    const height = keyboardHeight.value;
    lift.value = keyboardListLift(height, cap.value, emptyBelow.value);
    if (!settled.value || height <= 0) return;
    const at = read();
    if (!at) return;
    open.value = height;
    runOnJS(reportKeyboard)(height, at.offset, lift.value);
    if (at.content > at.viewport + 1) return;
    const waitForPadding = (frame: number) => {
      requestAnimationFrame(() => {
        if (open.value !== height) return;
        const current = read();
        if (bottomAligned.value && current && current.gap - at.gap < 1 && frame < PADDING_COMMIT_FRAMES) waitForPadding(frame + 1);
        else trim(height);
      });
    };
    waitForPadding(0);
  }, [bottomAligned, cap, emptyBelow, keyboardHeight, lift, open, read, reportKeyboard, settled, trim]);

  const leave = useCallback((offset: number, nextCap: number) => {
    'worklet';
    leaving.value = false;
    open.value = 0;
    trimmed.value = 0;
    cap.value = nextCap;
    follow();
    if (keyboardHeight.value <= 0) runOnJS(reportKeyboard)(0, offset, 0);
  }, [cap, follow, keyboardHeight, leaving, open, reportKeyboard, trimmed]);

  useAnimatedReaction(
    () => ({ height: keyboardHeight.value, settled: settled.value }),
    (now, before) => {
      const previous = before?.height ?? 0;
      if ((before && now.height === previous && now.settled === before.settled) || leaving.value) return;
      const covered = open.value;
      if (covered > 0) {
        if (now.height === covered) return;
        const at = read();
        const next = at && leaveKeyboardList({ ...at, lift: lift.value, covered, bottomAligned: bottomAligned.value,
          emptyBelow: emptyBelow.value });
        if (!at || !next) {
          leave(0, cap.value);
          return;
        }
        runOnJS(moveShift)(next.lift);
        const scrolls = Math.abs(next.offset - at.offset) >= 1;
        if (!scrolls && trimmed.value <= 0) {
          leave(next.offset, next.cap);
          return;
        }
        leaving.value = true;
        if (scrolls) scrollTo(scrollRef, 0, next.offset, false);
        const leaveAfterScroll = (frame: number) => {
          requestAnimationFrame(() => {
            if (scrolls && frame < SCROLL_COMMIT_FRAMES && Math.abs(nativeOffset.value - next.offset) > 1) leaveAfterScroll(frame + 1);
            else leave(next.offset, next.cap);
          });
        };
        leaveAfterScroll(0);
        return;
      }
      if (previous <= 0 && now.height > 0) {
        const at = read();
        cap.value = followsLatest.value || (at !== null && at.content <= at.viewport + 1) ? Infinity : 0;
      }
      follow();
      if (previous > 0 && now.height <= 0) runOnJS(reportKeyboard)(0, read()?.offset ?? 0, 0);
    },
    [follow, leave, moveShift, read, reportKeyboard],
  );

  const seek = useCallback((offset: number, animated: boolean) => {
    'worklet';
    const at = read();
    if (!at || open.value <= 0) {
      scrollTo(scrollRef, 0, Number.isFinite(offset) ? offset : at ? Math.max(0, at.content - at.viewport) : 0, animated);
      return;
    }
    const next = seekKeyboardList({ target: offset, content: at.content, viewport: at.viewport, trimmed: trimmed.value,
      covered: open.value, lift: lift.value });
    if (next.lift !== lift.value) {
      cap.value = next.lift >= open.value - 1 ? Infinity : next.lift;
      lift.value = animated ? withTiming(next.lift, { duration: motionDuration.base }) : next.lift;
    }
    scrollTo(scrollRef, 0, next.offset, animated);
    if (animated && Math.abs(next.offset - at.offset) >= 1) runOnJS(moveShift)(next.lift);
    else runOnJS(reportPosition)(next.offset, next.lift);
  }, [cap, lift, moveShift, open, read, reportPosition, scrollRef, trimmed]);

  const setRef = useCallback((node: ScrollViewInstance | null) => {
    scrollRef(node);
    if (node) {
      const direct = { scrollTo: node.scrollTo, scrollToEnd: node.scrollToEnd, measureInWindow: node.measureInWindow };
      Object.assign(node, {
        scrollTo: (...args: Parameters<ScrollViewInstance['scrollTo']>) => {
          const [options] = args;
          if (seen.current.open > 0 && typeof options === 'object' && typeof options?.y === 'number') {
            runOnUI(seek)(options.y, options.animated !== false);
          } else direct.scrollTo.apply(node, args);
        },
        scrollToEnd: (options?: { animated?: boolean }) => {
          if (seen.current.open > 0) runOnUI(seek)(Infinity, options?.animated !== false);
          else direct.scrollToEnd.call(node, options);
        },
        measureInWindow: (callback: Parameters<ScrollViewInstance['measureInWindow']>[0]) =>
          direct.measureInWindow.call(node, (x: number, y: number, width: number, height: number) => {
            const { height: full, open: covered, shift } = seen.current;
            callback(x, y + shift, width, covered > 0 ? full - covered : height);
          }),
      });
    }
    const target = forwardedRef.current;
    if (typeof target === 'function') target(node);
    else if (target) (target as { current: ScrollViewInstance | null }).current = node;
  }, [scrollRef, seek]);

  const raised = useAnimatedStyle(() => ({ transform: [{ translateY: -lift.value }] }));
  const shortened = useAnimatedStyle(() => ({ marginBottom: trimmed.value }));

  return (
    <Reanimated.View collapsable={false} style={[styles.fill, shortened, raised]}>
      <ComposerPullThroughScrollView
        {...props}
        bridge={bridge}
        innerViewRef={contentRef}
        ref={setRef}
        onLayout={(event: LayoutChangeEvent) => {
          const view = seen.current;
          const { width, height } = event.nativeEvent.layout;
          view.width = width;
          if (view.open > 0 && Math.abs(height - (view.height - view.open)) <= MOBILE_ANCHOR_VERIFY_TOLERANCE) return;
          view.height = height;
          if (view.open > 0) reportLayout();
          else latest.current.onLayout?.(event);
        }}
        onContentSizeChange={(width: number, height: number) => {
          seen.current.contentWidth = width;
          seen.current.contentHeight = height;
          latest.current.onContentSizeChange?.(width, height);
        }}
        onScroll={forward('onScroll')}
        onScrollBeginDrag={forward('onScrollBeginDrag')}
        onScrollEndDrag={forward('onScrollEndDrag')}
        onMomentumScrollBegin={forward('onMomentumScrollBegin')}
        onMomentumScrollEnd={forward('onMomentumScrollEnd')}
      />
    </Reanimated.View>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
