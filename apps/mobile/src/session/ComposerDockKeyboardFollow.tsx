import type { ComponentProps, ReactNode } from "react";
import { Platform, View } from "react-native";
import Reanimated, { useAnimatedStyle } from "react-native-reanimated";
import { KeyboardRise, type KeyboardHeight } from "@/session/chatKeyboardFollow";
import { useComposerDockKeyboardHeight } from "@/session/useComposerDockKeyboardHeight";

const TRACKS = Platform.OS === "ios";

function dockBottom(
  keyboardHeight: number,
  restingBottom: number,
  keyboardGap: number,
): number {
  "worklet";
  return Math.max(restingBottom, keyboardHeight + keyboardGap);
}

export function dockKeyboardLiftDistance(
  keyboardHeight: number,
  restingBottom: number,
  keyboardGap: number,
): number {
  "worklet";
  return dockBottom(keyboardHeight, restingBottom, keyboardGap) - restingBottom;
}

type ViewProps = ComponentProps<typeof View>;

export function DockKeyboardLift({
  active,
  restingBottom,
  keyboardGap,
  keyboardHeight,
  style,
  children,
  ...props
}: ViewProps & {
  active: boolean;
  restingBottom: number;
  keyboardGap: number;
  keyboardHeight?: KeyboardHeight;
  children?: ReactNode;
}) {
  if (!TRACKS && keyboardHeight)
    return (
      <KeyboardRise {...props} height={keyboardHeight} style={style}>
        {children}
      </KeyboardRise>
    );
  if (!TRACKS)
    return (
      <View {...props} style={style}>
        {children}
      </View>
    );
  return (
    <TrackingLift
      {...props}
      active={active}
      restingBottom={restingBottom}
      keyboardGap={keyboardGap}
      style={style}
    >
      {children}
    </TrackingLift>
  );
}
function TrackingLift({
  active,
  restingBottom,
  keyboardGap,
  style,
  children,
  ...props
}: ViewProps & {
  active: boolean;
  restingBottom: number;
  keyboardGap: number;
  children?: ReactNode;
}) {
  const keyboardHeight = useComposerDockKeyboardHeight(active);
  const lift = useAnimatedStyle(
    () => ({
      transform: [
        {
          translateY: active
            ? -dockKeyboardLiftDistance(
                keyboardHeight.value,
                restingBottom,
                keyboardGap,
              )
            : 0,
        },
      ],
    }),
    [active, keyboardGap, restingBottom],
  );
  return (
    <Reanimated.View {...props} style={[style, lift]}>
      {children}
    </Reanimated.View>
  );
}

export function DockKeyboardViewportSpacer({
  active,
  restingBottom = 0,
  keyboardGap = 0,
}: {
  active: boolean;
  restingBottom?: number;
  keyboardGap?: number;
}) {
  return TRACKS ? (
    <TrackingSpacer
      active={active}
      restingBottom={restingBottom}
      keyboardGap={keyboardGap}
    />
  ) : null;
}
function TrackingSpacer({
  active,
  restingBottom,
  keyboardGap,
}: {
  active: boolean;
  restingBottom: number;
  keyboardGap: number;
}) {
  const keyboardHeight = useComposerDockKeyboardHeight(active);
  const style = useAnimatedStyle(
    () => ({
      height: active
        ? dockKeyboardLiftDistance(
            keyboardHeight.value,
            restingBottom,
            keyboardGap,
          )
        : 0,
    }),
    [active, keyboardGap, restingBottom],
  );
  return <Reanimated.View pointerEvents="none" style={style} />;
}

export function DockKeyboardBottomSpacer({
  active,
  restingBottom,
  keyboardGap,
}: {
  active: boolean;
  restingBottom: number;
  keyboardGap: number;
}) {
  const keyboardHeight = useComposerDockKeyboardHeight(active);
  const style = useAnimatedStyle(
    () => ({
      height: dockBottom(keyboardHeight.value, restingBottom, keyboardGap),
    }),
    [keyboardGap, restingBottom],
  );
  return <Reanimated.View pointerEvents="none" style={style} />;
}
