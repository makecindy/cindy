import { useEffect, useRef, useState, type ReactNode } from "react";
import { Animated, Easing, Modal, Platform, Pressable, ScrollView, StyleSheet, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import { GestureHandlerRootView } from "@/platform/gestureHandler";
import { BlurBackdrop } from "@/session/BlurBackdrop";
import { useNativeSheetPresentation } from "@/session/nativeModalPresentation";
import { motionDuration, motionEasing, spacing } from "@/theme/tokens";
import { useReduceMotionEnabled } from "@/hooks/useReduceMotion";

export interface SessionActionSheetFrameProps {
  visible: boolean;
  onClose(): void;
  onClosed?(): void;
  children: ReactNode;
  scrollContent?: boolean;
}

export function SessionActionSheetFrame({
  visible,
  onClose,
  onClosed,
  children,
  scrollContent = false,
}: SessionActionSheetFrameProps) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [mounted, setMounted] = useState(visible);
  const presentation = useNativeSheetPresentation({
    kind: "sheet-modal",
    name: "session-action-sheet",
    visible: mounted,
    awaitDismiss: Platform.OS === "ios",
  });
  const progress = useRef(new Animated.Value(visible ? 1 : 0)).current;
  const animate = useReduceMotionEnabled() === false;

  useEffect(() => {
    if (visible) {
      setMounted(true);
      if (!animate) {
        progress.setValue(1);
        return;
      }
      Animated.timing(progress, {
        duration: motionDuration.enter,
        easing: Easing.bezier(...motionEasing.out),
        toValue: 1,
        useNativeDriver: true,
      }).start();
    } else {
      if (!animate) {
        progress.setValue(0);
        setMounted(false);
        return;
      }
      Animated.timing(progress, {
        duration: motionDuration.exit,
        easing: Easing.bezier(...motionEasing.in),
        toValue: 0,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished) setMounted(false);
      });
    }
  }, [animate, visible, progress]);

  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  const wasMountedRef = useRef(mounted);
  useEffect(() => {
    const wasMounted = wasMountedRef.current;
    wasMountedRef.current = mounted;
    if (wasMounted && !mounted) onClosedRef.current?.();
  }, [mounted]);

  const translateY = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [CARD_SLIDE_DISTANCE, 0],
  });
  return (
    <Modal
      supportedOrientations={[
        "portrait",
        "portrait-upside-down",
        "landscape-left",
        "landscape-right",
      ]}
      animationType="none"
      onDismiss={Platform.OS === "ios" ? presentation.markDismissed : undefined}
      onRequestClose={onClose}
      onShow={presentation.markShown}
      transparent
      visible={mounted}
    >
      <GestureHandlerRootView style={styles.overlay}>
        <Animated.View style={[StyleSheet.absoluteFill, { opacity: progress }]}>
          <BlurBackdrop />
          <Pressable
            accessibilityLabel={t("session.row.closeActionMenu")}
            onPress={onClose}
            style={styles.backdrop}
            testID="home.sessionActions.backdrop"
          />
        </Animated.View>
        <Animated.View
          style={[
            styles.cardArea,
            {
              paddingBottom: Math.max(insets.bottom, spacing.md),
              transform: [{ translateY }],
            },
          ]}
          testID="home.sessionActions"
        >
          {scrollContent ? (
            <ScrollView style={{ maxHeight: height * 0.8 }} keyboardShouldPersistTaps="handled">
              {children}
            </ScrollView>
          ) : children}
        </Animated.View>
      </GestureHandlerRootView>
    </Modal>
  );
}
const CARD_SLIDE_DISTANCE = 360;
const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: "flex-end" },
  backdrop: { flex: 1 },
  cardArea: { gap: spacing.sm, paddingHorizontal: spacing.md },
});
