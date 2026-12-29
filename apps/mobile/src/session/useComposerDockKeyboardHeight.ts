import { useContext, useLayoutEffect, useRef } from "react";
import {
  Keyboard,
  useWindowDimensions,
  type KeyboardEvent,
  type KeyboardMetrics,
} from "react-native";
import {
  KeyboardState,
  useAnimatedKeyboard,
  useDerivedValue,
  useSharedValue,
} from "react-native-reanimated";
import { subscribeAppForegroundState } from "@/platform/appForegroundState";
import { GeometryContext } from "@/platform/geometryContext";
import {
  iosKeyboardOverlap,
  isForeignKeyboardEvent,
  isOffscreenOrEmptyKeyboardFrame,
  loadDockedKeyboardHeights,
  subscribeDockedKeyboardHeights,
} from "@/session/keyboardOverlap";

export function useComposerDockKeyboardHeight(enabled = true) {
  const keyboard = useAnimatedKeyboard();
  const adaptive = useContext(GeometryContext);
  const windowDimensions = useWindowDimensions();
  const viewportWidth = adaptive?.width ?? windowDimensions.width;
  const viewportHeight = adaptive?.height ?? windowDimensions.height;
  const settledHeight = useSharedValue(-1);
  const windowOverlap = adaptive?.keyboardOverlap;
  const overlapRef = useRef(windowOverlap);
  const recomputeRef = useRef<(() => void) | undefined>(undefined);

  useLayoutEffect(() => {
    overlapRef.current = windowOverlap;
    recomputeRef.current?.();
  }, [windowOverlap]);

  useLayoutEffect(() => {
    if (!enabled) return;
    const viewport = { width: viewportWidth, height: viewportHeight };
    loadDockedKeyboardHeights();
    const overlap = (frame: KeyboardMetrics | undefined) =>
      !frame || frame.screenY === 0 ? 0 : iosKeyboardOverlap(frame, viewport, overlapRef.current);
    let shown = Keyboard.isVisible();
    let hiding = false;
    let lastFrame: KeyboardMetrics | undefined = shown
      ? Keyboard.metrics() ?? undefined
      : undefined;
    settledHeight.value = shown ? overlap(lastFrame) : 0;
    const settle = (event: KeyboardEvent) => {
      lastFrame = event.endCoordinates;
      settledHeight.value = overlap(lastFrame);
    };
    const invalidate = () => {
      settledHeight.value = -1;
    };
    const subscriptions = [
      Keyboard.addListener("keyboardWillShow", (event) => {
        if (isForeignKeyboardEvent(event)) return;
        hiding = false;
        shown = true;
        invalidate();
      }),
      Keyboard.addListener("keyboardWillHide", (event) => {
        if (isForeignKeyboardEvent(event)) return;
        hiding = true;
        shown = false;
        lastFrame = undefined;
        invalidate();
      }),
      Keyboard.addListener("keyboardDidShow", (event) => {
        if (isForeignKeyboardEvent(event) || hiding) return;
        if (isOffscreenOrEmptyKeyboardFrame(event.endCoordinates, viewport, overlapRef.current)) {
          shown = false;
          lastFrame = undefined;
          settledHeight.value = 0;
          return;
        }
        shown = true;
        settle(event);
      }),
      Keyboard.addListener("keyboardDidChangeFrame", (event) => {
        if (isForeignKeyboardEvent(event)) return;
        if (shown) settle(event);
      }),
      Keyboard.addListener("keyboardDidHide", (event) => {
        if (isForeignKeyboardEvent(event)) return;
        hiding = false;
        shown = false;
        lastFrame = undefined;
        settledHeight.value = 0;
      }),
    ];
    const appStateSubscription = subscribeAppForegroundState((nextState) => {
      if (nextState !== "active" || Keyboard.isVisible()) return;
      hiding = false;
      if (!shown && settledHeight.value === 0) return;
      shown = false;
      lastFrame = undefined;
      settledHeight.value = 0;
    });
    const recompute = () => {
      if (lastFrame && settledHeight.value >= 0) {
        settledHeight.value = overlap(lastFrame);
      }
    };
    recomputeRef.current = recompute;
    const unsubscribe = subscribeDockedKeyboardHeights(recompute);
    return () => {
      recomputeRef.current = undefined;
      appStateSubscription?.remove();
      unsubscribe();
      for (const subscription of subscriptions) subscription.remove();
    };
  }, [enabled, settledHeight, viewportWidth, viewportHeight]);

  return useDerivedValue(() => {
    if (!enabled) return 0;
    const moving =
      keyboard.state.value === KeyboardState.OPENING ||
      keyboard.state.value === KeyboardState.CLOSING;
    return !moving && settledHeight.value >= 0
      ? settledHeight.value
      : keyboard.height.value;
  });
}
