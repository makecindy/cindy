import { useEffect, useRef, useState } from "react";
import { StyleSheet, View, type GestureResponderEvent } from "react-native";
import { useTranslation } from "react-i18next";
import { Text } from "@/components/AppText";
import { BlurBackdrop } from "@/session/BlurBackdrop";
import {
  fontWeight,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
} from "@/theme";
import { FoldTouchpad } from "./FoldTouchpad";

export function PortraitTouchpad({
  send,
  enabled,
}: {
  send(message: object): void;
  enabled: boolean;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const buttonTouchIds = useRef(new Set<string | number>());

  return (
    <View
      testID="remoteDesktop.portraitTouchpad"
      style={[styles.container, { borderColor: colors.border }]}
    >
      <BlurBackdrop intensity={60} overlayColor={colors.surfaceTranslucent} />
      <View style={styles.surface}>
        <FoldTouchpad
          bare
          showLabel
          multiTouch
          excludedTouchIds={buttonTouchIds}
          send={send}
          enabled={enabled}
          testID="remoteDesktop.portraitTouchpadSurface"
          accessibilityLabel={t("remoteDesktop.standaloneTouchpad")}
          accessibilityHint={t("remoteDesktop.standaloneTouchpadHint")}
        />
      </View>
      <View style={[styles.divider, { backgroundColor: colors.border }]} />
      <View style={styles.buttons}>
        <TouchpadButton
          button={0}
          enabled={enabled}
          label={t("remoteDesktop.leftClick")}
          send={send}
          activeTouchIds={buttonTouchIds}
          testID="remoteDesktop.portraitTouchpadLeft"
        />
        <View
          style={[styles.buttonDivider, { backgroundColor: colors.border }]}
        />
        <TouchpadButton
          button={2}
          enabled={enabled}
          label={t("remoteDesktop.rightClick")}
          send={send}
          activeTouchIds={buttonTouchIds}
          testID="remoteDesktop.portraitTouchpadRight"
        />
      </View>
    </View>
  );
}

function TouchpadButton({
  button,
  enabled,
  label,
  send,
  activeTouchIds,
  testID,
}: {
  button: 0 | 2;
  enabled: boolean;
  label: string;
  send(message: object): void;
  activeTouchIds: { current: Set<string | number> };
  testID: string;
}) {
  const { colors } = useTheme();
  const [pressed, setPressed] = useState(false);
  const pressedRef = useRef(false);
  const touchIdRef = useRef<string | number | null>(null);

  useEffect(
    () => () => {
      if (touchIdRef.current !== null) {
        activeTouchIds.current.delete(touchIdRef.current);
      }
      if (pressedRef.current) {
        pressedRef.current = false;
        touchIdRef.current = null;
        setPressed(false);
        send({ type: "releaseInput" });
      }
    },
    [activeTouchIds, enabled, send],
  );

  const handleTouchStart = (e?: GestureResponderEvent) => {
    if (!enabled || pressedRef.current) return;
    const id = e?.nativeEvent?.identifier ?? null;
    pressedRef.current = true;
    touchIdRef.current = id;
    if (id !== null) activeTouchIds.current.add(id);
    setPressed(true);
    send({ type: "nativeTouchpad", button, down: true });
  };

  const handleTouchEnd = (e?: GestureResponderEvent) => {
    if (!pressedRef.current) return;
    const activeId = touchIdRef.current;
    if (activeId !== null) {
      const id = e?.nativeEvent?.identifier;
      const changed = e?.nativeEvent?.changedTouches;
      const matchesChanged =
        Array.isArray(changed) && changed.some((t) => t.identifier === activeId);
      if (id !== undefined && id !== activeId && !matchesChanged) return;
      activeTouchIds.current.delete(activeId);
    }
    pressedRef.current = false;
    touchIdRef.current = null;
    setPressed(false);
    send({ type: "nativeTouchpad", button, down: false });
  };

  const handleTouchCancel = () => {
    if (!pressedRef.current) return;
    if (touchIdRef.current !== null) {
      activeTouchIds.current.delete(touchIdRef.current);
    }
    pressedRef.current = false;
    touchIdRef.current = null;
    setPressed(false);
    send({ type: "nativeTouchpad", button, down: false });
  };

  return (
    <View
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !enabled, selected: pressed }}
      accessibilityActions={[{ name: "activate" }]}
      onAccessibilityAction={() => {
        if (enabled) send({ type: "nativeTouchpad", tap: true, button });
      }}
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchCancel}
      style={[
        styles.button,
        pressed && { backgroundColor: colors.surfaceChip },
      ]}
    >
      <View pointerEvents="none">
        <Text
          style={[
            styles.buttonLabel,
            { color: pressed ? colors.textPrimary : colors.textSecondary },
          ]}
        >
          {label}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    marginHorizontal: spacing.sm,
    overflow: "hidden",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container,
  },
  surface: {
    flex: 1,
    minHeight: 44,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
  },
  buttons: {
    flexDirection: "row",
    minHeight: 44,
  },
  buttonDivider: {
    width: StyleSheet.hairlineWidth,
  },
  button: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonLabel: {
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
    textAlign: "center",
  },
});
