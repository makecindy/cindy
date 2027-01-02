import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { Keyboard, Platform, StyleSheet, type KeyboardMetrics, type ViewInstance } from 'react-native';
import Reanimated, {
  KeyboardState,
  useAnimatedKeyboard,
  useAnimatedReaction,
  useAnimatedRef,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  type AnimatedRef,
  type SharedValue,
} from 'react-native-reanimated';
import { useMessageHistoryActive } from '@/session/messageHistoryActivity';

const KEYBOARD_ANIMATION_GRACE_MS = 100;
const KEYBOARD_ROUNDING = 2;
const NOT_REPORTED = -1;
const NO_HEIGHT = { height: 0 };

export type KeyboardHeight = Readonly<Pick<SharedValue<number>, 'value'>>;

export interface ScreenKeyboard {
  height: KeyboardHeight;
  settled: Readonly<Pick<SharedValue<boolean>, 'value'>>;
}

export interface ChatKeyboardFollow extends ScreenKeyboard {
  followsLatest: SharedValue<boolean>;
  questionStopTime: SharedValue<number>;
  bottomAligned: SharedValue<boolean>;
  contentTop: AnimatedRef<ViewInstance>;
  contentEnd: AnimatedRef<ViewInstance>;
  coveredHeight: RefObject<number>;
}

export const ChatKeyboardContext = createContext<ChatKeyboardFollow | null>(null);

export function resolveKeyboardHeight(live: number, reported: number, moving: boolean): number {
  'worklet';
  return !moving && reported >= 0 && Math.abs(reported - live) > KEYBOARD_ROUNDING ? reported : live;
}

export function useAndroidKeyboard(enabled: boolean, bottomInset: number): ScreenKeyboard {
  const keyboard = useAnimatedKeyboard();
  const reported = useSharedValue(NOT_REPORTED);
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const report = (frame: KeyboardMetrics | null | undefined) => {
      reported.value = frame ? Math.max(0, frame.height + bottomInset) : 0;
    };
    const reportSettled = (frame: KeyboardMetrics | undefined) => {
      clearTimeout(timer);
      timer = setTimeout(() => report(frame), KEYBOARD_ANIMATION_GRACE_MS);
    };
    report(Keyboard.isVisible() ? Keyboard.metrics() : undefined);
    const subscriptions = [
      Keyboard.addListener('keyboardDidShow', event => reportSettled(event.endCoordinates)),
      Keyboard.addListener('keyboardDidHide', () => reportSettled(undefined)),
    ];
    return () => {
      clearTimeout(timer);
      for (const subscription of subscriptions) subscription.remove();
    };
  }, [bottomInset, enabled, reported]);
  useAnimatedReaction(
    () => [keyboard.height.value, keyboard.state.value],
    (_, previous) => {
      if (previous) reported.value = NOT_REPORTED;
    },
  );
  const moving = useDerivedValue(() =>
    keyboard.state.value === KeyboardState.OPENING || keyboard.state.value === KeyboardState.CLOSING);
  const height = useDerivedValue(
    () => enabled ? resolveKeyboardHeight(keyboard.height.value, reported.value, moving.value) : 0, [enabled]);
  const settled = useDerivedValue(() => height.value > 0 && !moving.value);
  return useMemo(() => ({ height, settled }), [height, settled]);
}

export const useScreenKeyboard: (enabled: boolean, bottomInset: number) => ScreenKeyboard | null =
  Platform.OS === 'android' ? useAndroidKeyboard : () => null;

export function ChatKeyboardList({ keyboard: { height, settled }, children }: { keyboard: ScreenKeyboard; children: ReactNode }) {
  const followsLatest = useSharedValue(true);
  const questionStopTime = useSharedValue(0);
  const bottomAligned = useSharedValue(true);
  const contentTop = useAnimatedRef<ViewInstance>();
  const contentEnd = useAnimatedRef<ViewInstance>();
  const coveredHeight = useRef(0);
  const follow = useMemo(() => ({
    height, settled, followsLatest, questionStopTime, bottomAligned, contentTop, contentEnd, coveredHeight,
  }), [height, settled, followsLatest, questionStopTime, bottomAligned, contentTop, contentEnd]);
  return <ChatKeyboardContext.Provider value={follow}>{children}</ChatKeyboardContext.Provider>;
}

export function useInlineEditingReport(editing: boolean, report: ((editing: boolean) => void) | undefined) {
  const active = useMessageHistoryActive();
  useLayoutEffect(() => {
    if (!active || !editing) return;
    report?.(true);
    return () => report?.(false);
  }, [active, editing, report]);
}

type ViewProps = ComponentProps<typeof Reanimated.View>;

export function KeyboardRise({ height, style, children, ...props }: ViewProps & { height: KeyboardHeight; children?: ReactNode }) {
  const rise = useAnimatedStyle(() => ({ transform: [{ translateY: -height.value }] }));
  return <Reanimated.View {...props} style={[style, rise]}>{children}</Reanimated.View>;
}

function AndroidKeyboardSpacer({ active, bottomInset }: { active: boolean; bottomInset: number }) {
  const { height } = useAndroidKeyboard(active, bottomInset);
  const space = useAnimatedStyle(() => ({ height: Math.max(0, height.value - bottomInset) }), [bottomInset]);
  return <Reanimated.View pointerEvents="none" style={space} />;
}

export const KeyboardSpacer: (props: { active: boolean; bottomInset: number }) => ReactNode =
  Platform.OS === 'android' ? AndroidKeyboardSpacer : () => null;

export function KeyboardClip({ height, style, contentStyle, children, ...props }: ViewProps & {
  height: KeyboardHeight; contentStyle: ViewProps['style']; children?: ReactNode;
}) {
  const content = useAnimatedStyle(() => ({ transform: [{ translateY: height.value }] }));
  return <KeyboardRise collapsable={false} {...props} height={height} style={style}>
    <Reanimated.View collapsable={false} style={[contentStyle, content]}>{children}</Reanimated.View>
  </KeyboardRise>;
}

export function ChatKeyboardRise({ children }: { children: ReactNode }) {
  const keyboard = useContext(ChatKeyboardContext);
  return keyboard
    ? <KeyboardRise height={keyboard.height} pointerEvents="box-none" style={StyleSheet.absoluteFill}>{children}</KeyboardRise>
    : <>{children}</>;
}

export function ChatContentMarker({ at }: { at: 'contentTop' | 'contentEnd' }) {
  const keyboard = useContext(ChatKeyboardContext);
  return keyboard ? <Reanimated.View ref={keyboard[at]} collapsable={false} pointerEvents="none" style={NO_HEIGHT} /> : null;
}
