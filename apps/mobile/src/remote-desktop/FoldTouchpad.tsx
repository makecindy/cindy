import { useEffect, useRef } from "react";
import { StyleSheet, View, type GestureResponderEvent } from "react-native";
import { useTranslation } from "react-i18next";
import { Text } from "@/components/AppText";
import { BlurBackdrop } from "@/session/BlurBackdrop";
import { radius, spacing, useTheme } from "@/theme";

type TouchPoint = {
  pageX: number;
  pageY: number;
  identifier?: string | number;
};

function isValidPoint(t: unknown): t is TouchPoint {
  if (!t || typeof t !== "object") return false;
  const p = t as { pageX?: unknown; pageY?: unknown };
  return Number.isFinite(p.pageX) && Number.isFinite(p.pageY);
}

function readList(list: unknown): TouchPoint[] {
  if (!Array.isArray(list)) return [];
  return list.filter((t): t is TouchPoint => isValidPoint(t));
}

function readStartingTouches(e?: GestureResponderEvent): TouchPoint[] {
  const ne = e?.nativeEvent;
  if (!ne) return [];
  const changed = readList(ne.changedTouches);
  if (changed.length > 0) return changed;
  const touches = readList(ne.touches);
  if (ne.identifier !== undefined) {
    const matched = touches.filter((t) => t.identifier === ne.identifier);
    if (matched.length > 0) return matched;
  }
  if (touches.length > 0) return touches;
  const fallback: TouchPoint = {
    pageX: ne.pageX,
    pageY: ne.pageY,
    identifier: ne.identifier,
  };
  return isValidPoint(fallback) ? [fallback] : [];
}

function readTrackedTouches(
  e: GestureResponderEvent | undefined,
  activeIds: ReadonlySet<string | number>,
  usesIds: boolean,
): TouchPoint[] {
  const ne = e?.nativeEvent;
  if (!ne) return [];
  const touches = readList(ne.touches);
  if (usesIds) {
    if (activeIds.size === 0) return [];
    if (touches.length > 0) {
      const matched = touches.filter(
        (t) => t.identifier !== undefined && activeIds.has(t.identifier),
      );
      if (matched.length > 0) return matched;
      if (touches.some((t) => t.identifier !== undefined)) return [];
    }
    const fallback: TouchPoint = {
      pageX: ne.pageX,
      pageY: ne.pageY,
      identifier: ne.identifier,
    };
    if (
      isValidPoint(fallback) &&
      ne.identifier !== undefined &&
      activeIds.has(ne.identifier)
    ) {
      return [fallback];
    }
    return [];
  }
  if (touches.length > 0) return touches;
  const fallback: TouchPoint = {
    pageX: ne.pageX,
    pageY: ne.pageY,
    identifier: ne.identifier,
  };
  return isValidPoint(fallback) ? [fallback] : [];
}

function readEndedIds(e?: GestureResponderEvent): Array<string | number> {
  const ne = e?.nativeEvent;
  if (!ne) return [];
  if (Array.isArray(ne.changedTouches) && ne.changedTouches.length > 0) {
    const ids: Array<string | number> = [];
    for (const item of ne.changedTouches) {
      if (item && typeof item === "object" && item.identifier !== undefined) {
        ids.push(item.identifier);
      }
    }
    if (ids.length > 0) return ids;
  }
  return ne.identifier !== undefined ? [ne.identifier] : [];
}

function midpoint(pts: TouchPoint[]): { x: number; y: number } {
  if (pts.length >= 2) {
    return {
      x: (pts[0]!.pageX + pts[1]!.pageX) / 2,
      y: (pts[0]!.pageY + pts[1]!.pageY) / 2,
    };
  }
  return { x: pts[0]?.pageX ?? 0, y: pts[0]?.pageY ?? 0 };
}

export function FoldTouchpad({
  send,
  enabled,
  bare = false,
  showLabel,
  multiTouch = false,
  testID = "remoteDesktop.foldTouchpad",
  accessibilityLabel,
  accessibilityHint,
}: {
  send(message: object): void;
  enabled: boolean;
  bare?: boolean;
  showLabel?: boolean;
  multiTouch?: boolean;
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
    scrollDistance: number;
    time: number;
    fingers: number;
    maxFingers: number;
    scrollRestX: number;
    scrollRestY: number;
    activeIds: Set<string | number>;
    usesIds: boolean;
  } | null>(null);
  useEffect(
    () => () => {
      touch.current = null;
      send({ type: "releaseInput" });
    },
    [enabled, send],
  );
  const labelVisible = showLabel ?? !bare;
  const endSurfaceTouches = (e: GestureResponderEvent) => {
    if (!multiTouch) return;
    const last = touch.current;
    if (!last) return;
    for (const id of readEndedIds(e)) {
      last.activeIds.delete(id);
    }
    if (last.usesIds) {
      last.fingers = last.activeIds.size;
    }
  };
  return (
    <View
      testID={testID}
      accessibilityLabel={accessibilityLabel ?? t("remoteDesktop.pointer")}
      accessibilityHint={accessibilityHint ?? t("remoteDesktop.pointerHint")}
      accessibilityState={{ disabled: !enabled }}
      onStartShouldSetResponder={() => enabled}
      onResponderGrant={(e) => {
        if (!multiTouch) {
          touch.current = {
            x: e.nativeEvent.pageX,
            y: e.nativeEvent.pageY,
            distance: 0,
            scrollDistance: 0,
            time: Date.now(),
            fingers: 1,
            maxFingers: 1,
            scrollRestX: 0,
            scrollRestY: 0,
            activeIds: new Set(),
            usesIds: false,
          };
          send({ type: "nativeTouchpad", phase: "start" });
          return;
        }
        const started = readStartingTouches(e);
        const activeIds = new Set<string | number>();
        for (const pt of started) {
          if (pt.identifier !== undefined) activeIds.add(pt.identifier);
        }
        const usesIds = activeIds.size > 0;
        const pts = usesIds
          ? readTrackedTouches(e, activeIds, true)
          : started;
        const fingers = pts.length >= 2 ? 2 : 1;
        const center = midpoint(pts);
        touch.current = {
          x: center.x,
          y: center.y,
          distance: 0,
          scrollDistance: 0,
          time: Date.now(),
          fingers,
          maxFingers: fingers,
          scrollRestX: 0,
          scrollRestY: 0,
          activeIds,
          usesIds,
        };
        send({ type: "nativeTouchpad", phase: "start" });
      }}
      onTouchStart={(e) => {
        if (!multiTouch || !enabled) return;
        const last = touch.current;
        if (!last) return;
        const started = readStartingTouches(e);
        let added = false;
        for (const pt of started) {
          if (pt.identifier !== undefined) {
            if (!last.activeIds.has(pt.identifier)) added = true;
            last.activeIds.add(pt.identifier);
            last.usesIds = true;
          }
        }
        const pts = readTrackedTouches(e, last.activeIds, last.usesIds);
        if (pts.length >= 2 && (last.fingers < 2 || added)) {
          const center = midpoint(pts);
          last.fingers = 2;
          last.maxFingers = 2;
          last.x = center.x;
          last.y = center.y;
          last.scrollDistance = 0;
          last.scrollRestX = 0;
          last.scrollRestY = 0;
        }
      }}
      onResponderMove={(e) => {
        const last = touch.current;
        if (!last || !enabled) return;
        if (!multiTouch) {
          const dx = e.nativeEvent.pageX - last.x,
            dy = e.nativeEvent.pageY - last.y;
          last.x = e.nativeEvent.pageX;
          last.y = e.nativeEvent.pageY;
          last.distance += Math.abs(dx) + Math.abs(dy);
          send({ type: "nativeTouchpad", dx, dy });
          return;
        }
        const pts = readTrackedTouches(e, last.activeIds, last.usesIds);
        if (pts.length >= 2) {
          const center = midpoint(pts);
          if (last.fingers < 2) {
            last.fingers = 2;
            last.maxFingers = 2;
            last.x = center.x;
            last.y = center.y;
            last.scrollDistance = 0;
            last.scrollRestX = 0;
            last.scrollRestY = 0;
            return;
          }
          const dx = center.x - last.x;
          const dy = center.y - last.y;
          last.x = center.x;
          last.y = center.y;
          const step = Math.abs(dx) + Math.abs(dy);
          last.distance += step;
          last.scrollDistance += step;
          const sx = last.scrollRestX - dx;
          const sy = last.scrollRestY - dy;
          if (last.scrollDistance < 8) {
            last.scrollRestX = sx;
            last.scrollRestY = sy;
            return;
          }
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
      onTouchEnd={endSurfaceTouches}
      onTouchCancel={endSurfaceTouches}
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
            multiTouch && last.maxFingers >= 2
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
        <View pointerEvents="none" testID={`${testID}.label`}>
          <Text style={[styles.label, { color: colors.textTertiary }]}>
            {t("remoteDesktop.pointer")}
          </Text>
        </View>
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
