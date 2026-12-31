import { useEffect, useRef } from "react";
import { StyleSheet, View, type GestureResponderEvent } from "react-native";
import { useTranslation } from "react-i18next";
import { Text } from "@/components/AppText";
import { BlurBackdrop } from "@/session/BlurBackdrop";
import { radius, spacing, useTheme } from "@/theme";

type TouchPoint = { pageX: number; pageY: number; target?: string | number };

function readTouches(e?: GestureResponderEvent): TouchPoint[] {
  const ne = e?.nativeEvent;
  if (!ne) return [];
  if (Array.isArray(ne.touches) && ne.touches.length > 0) {
    const target = ne.target;
    const matched = ne.touches.filter(
      (t) =>
        (t.target === undefined || target === undefined || t.target === target) &&
        Number.isFinite(t.pageX) &&
        Number.isFinite(t.pageY),
    );
    if (matched.length > 0) return matched;
  }
  if (Number.isFinite(ne.pageX) && Number.isFinite(ne.pageY)) {
    return [{ pageX: ne.pageX, pageY: ne.pageY }];
  }
  return [];
}

export function FoldTouchpad({
  send,
  enabled,
  bare = false,
  showLabel,
  testID = "remoteDesktop.foldTouchpad",
  accessibilityLabel,
  accessibilityHint,
}: {
  send(message: object): void;
  enabled: boolean;
  bare?: boolean;
  showLabel?: boolean;
  testID?: string;
  accessibilityLabel?: string;
  accessibilityHint?: string;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const touch = useRef<{
    x: number;
    y: number;
    distance: number;
    time: number;
    fingers: number;
    maxFingers: number;
    scrollRestX: number;
    scrollRestY: number;
  } | null>(null);
  useEffect(
    () => () => {
      touch.current = null;
      send({ type: "releaseInput" });
    },
    [enabled, send],
  );
  const labelVisible = showLabel ?? !bare;
  return (
    <View
      testID={testID}
      accessibilityLabel={accessibilityLabel ?? t("remoteDesktop.pointer")}
      accessibilityHint={accessibilityHint ?? t("remoteDesktop.pointerHint")}
      accessibilityState={{ disabled: !enabled }}
      onStartShouldSetResponder={() => enabled}
      onResponderGrant={(e) => {
        const pts = readTouches(e);
        const fingers = pts.length >= 2 ? 2 : 1;
        const x =
          fingers === 2
            ? (pts[0]!.pageX + pts[1]!.pageX) / 2
            : (pts[0]?.pageX ?? 0);
        const y =
          fingers === 2
            ? (pts[0]!.pageY + pts[1]!.pageY) / 2
            : (pts[0]?.pageY ?? 0);
        touch.current = {
          x,
          y,
          distance: 0,
          time: Date.now(),
          fingers,
          maxFingers: fingers,
          scrollRestX: 0,
          scrollRestY: 0,
        };
        send({ type: "nativeTouchpad", phase: "start" });
      }}
      onResponderMove={(e) => {
        const last = touch.current;
        if (!last || !enabled) return;
        const pts = readTouches(e);
        if (pts.length >= 2) {
          const mx = (pts[0]!.pageX + pts[1]!.pageX) / 2;
          const my = (pts[0]!.pageY + pts[1]!.pageY) / 2;
          if (last.fingers < 2) {
            last.fingers = 2;
            last.maxFingers = 2;
            last.x = mx;
            last.y = my;
            return;
          }
          const dx = mx - last.x;
          const dy = my - last.y;
          last.x = mx;
          last.y = my;
          last.distance += Math.abs(dx) + Math.abs(dy);
          if (last.distance < 8) return;
          const sx = last.scrollRestX - dx;
          const sy = last.scrollRestY - dy;
          const wx = Math.trunc(sx);
          const wy = Math.trunc(sy);
          last.scrollRestX = sx - wx;
          last.scrollRestY = sy - wy;
          if (wx || wy) {
            send({ type: "nativeTouchpad", scrollDx: wx, scrollDy: wy });
          }
          return;
        }
        if (last.maxFingers >= 2) return;
        const pt = pts[0];
        if (!pt) return;
        const dx = pt.pageX - last.x,
          dy = pt.pageY - last.y;
        last.x = pt.pageX;
        last.y = pt.pageY;
        last.distance += Math.abs(dx) + Math.abs(dy);
        send({ type: "nativeTouchpad", dx, dy });
      }}
      onResponderRelease={() => {
        const last = touch.current;
        touch.current = null;
        if (
          enabled &&
          last &&
          last.distance < 8 &&
          Date.now() - last.time < 400
        ) {
          send(
            last.maxFingers >= 2
              ? { type: "nativeTouchpad", tap: true, button: 2 }
              : { type: "nativeTouchpad", tap: true },
          );
        }
        send({ type: "nativeTouchpad", phase: "end" });
      }}
      onResponderTerminate={() => {
        touch.current = null;
        send({ type: "releaseInput" });
      }}
      style={
        bare
          ? styles.bare
          : [styles.pad, { borderColor: colors.border }]
      }
    >
      {!bare && (
        <BlurBackdrop
          intensity={60}
          overlayColor={colors.surfaceTranslucent}
        />
      )}
      {labelVisible && (
        <Text style={[styles.label, { color: colors.textTertiary }]}>
          {t("remoteDesktop.pointer")}
        </Text>
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  bare: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  pad: {
    flex: 1,
    minHeight: 44,
    margin: spacing.sm,
    overflow: "hidden",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container,
    alignItems: "center",
    justifyContent: "center",
  },
  label: {
    paddingHorizontal: spacing.sm,
    textAlign: "center",
  },
});
