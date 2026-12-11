import type { ComponentProps, ReactNode } from "react";
import { Platform, View } from "react-native";
import Reanimated, { useAnimatedStyle } from "react-native-reanimated";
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

type ViewProps = ComponentProps<typeof View>;

export function DockKeyboardLift({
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
  const keyboardHeight = useComposerDockKeyboardHeight();
  const lift = useAnimatedStyle(
    () => ({
      transform: [
        {
          translateY: active
            ? restingBottom -
              dockBottom(keyboardHeight.value, restingBottom, keyboardGap)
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

export function DockKeyboardViewportSpacer({ active }: { active: boolean }) {
  return TRACKS ? <TrackingSpacer active={active} /> : null;
}
function TrackingSpacer({ active }: { active: boolean }) {
  const keyboardHeight = useComposerDockKeyboardHeight();
  const style = useAnimatedStyle(
    () => ({ height: active ? keyboardHeight.value : 0 }),
    [active],
  );
  return <Reanimated.View pointerEvents="none" style={style} />;
}

export function DockKeyboardBottomSpacer({
  restingBottom,
  keyboardGap,
}: {
  restingBottom: number;
  keyboardGap: number;
}) {
  const keyboardHeight = useComposerDockKeyboardHeight();
  const style = useAnimatedStyle(
    () => ({
      height: dockBottom(keyboardHeight.value, restingBottom, keyboardGap),
    }),
    [keyboardGap, restingBottom],
  );
  return <Reanimated.View pointerEvents="none" style={style} />;
}
