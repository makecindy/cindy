import { useContext, useLayoutEffect } from "react";
import { GeometryContext } from "@/platform/AdaptiveWindowContext";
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
import {
  iosKeyboardOverlap,
  loadDockedKeyboardHeights,
  subscribeDockedKeyboardHeights,
} from "@/session/keyboardOverlap";

export function useComposerDockKeyboardHeight() {
  const keyboard = useAnimatedKeyboard();
  const viewport = useWindowDimensions();
  const windowGeometry = useContext(GeometryContext);
  const windowOverlap = windowGeometry?.width === viewport.width && windowGeometry.height === viewport.height
    ? windowGeometry.keyboardOverlap : undefined;
  const settledHeight = useSharedValue(-1);

  useLayoutEffect(() => {
    loadDockedKeyboardHeights();
    const overlap = (frame: KeyboardMetrics | undefined) =>
      !frame || frame.screenY === 0 ? 0 : iosKeyboardOverlap(frame, viewport, windowOverlap);
    let shown = Keyboard.isVisible();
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
      Keyboard.addListener("keyboardWillShow", () => {
        shown = true;
        invalidate();
      }),
      Keyboard.addListener("keyboardWillHide", () => {
        shown = false;
        invalidate();
      }),
      Keyboard.addListener("keyboardDidShow", (event) => {
        shown = true;
        settle(event);
      }),
      Keyboard.addListener("keyboardDidChangeFrame", (event) => {
        if (shown) settle(event);
      }),
      Keyboard.addListener("keyboardDidHide", () => {
        shown = false;
        lastFrame = undefined;
        settledHeight.value = 0;
      }),
    ];
    const unsubscribe = subscribeDockedKeyboardHeights(() => {
      if (lastFrame && settledHeight.value >= 0) {
        settledHeight.value = overlap(lastFrame);
      }
    });
    return () => {
      unsubscribe();
      for (const subscription of subscriptions) subscription.remove();
    };
  }, [settledHeight, viewport.width, viewport.height, windowOverlap]);

  return useDerivedValue(() => {
    const moving =
      keyboard.state.value === KeyboardState.OPENING ||
      keyboard.state.value === KeyboardState.CLOSING;
    return !moving && settledHeight.value >= 0
      ? settledHeight.value
      : keyboard.height.value;
  });
}
