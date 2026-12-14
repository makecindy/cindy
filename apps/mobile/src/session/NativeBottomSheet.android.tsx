import {
  Host,
  ModalBottomSheet,
  RNHostView,
  type ModalBottomSheetRef,
} from "@expo/ui/jetpack-compose";
import { useEffect, useMemo, useRef, useState } from "react";
import { useWindowDimensions } from "react-native";
import { boostAndroidWindowFrameRate } from "@/platform/androidFrameRate";
import { GestureHandlerRootView } from "@/platform/gestureHandler";
import { PaneViewportProvider } from "@/platform/AdaptiveWindowContext";
import { useTheme } from "@/theme";
import { NativeSheetContext } from "./NativeSheetContext";
import type { NativeBottomSheetProps } from "./NativeBottomSheet";
import { useNativeSheetPresentation } from "./nativeModalPresentation";

export function NativeBottomSheet({
  visible,
  onClose,
  onClosed,
  children,
}: NativeBottomSheetProps) {
  const { colors, mode } = useTheme();
  const window = useWindowDimensions();
  const width = Math.min(window.width, 640);
  const height = window.height * 0.85;
  const sheet = useRef<ModalBottomSheetRef>(null);
  const [mounted, setMounted] = useState(visible);
  const presentation = useNativeSheetPresentation({
    kind: "sheet-modal",
    name: "native.bottomSheet",
    visible: mounted,
    awaitDismiss: false,
  });
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  const wasMounted = useRef(mounted);
  useEffect(() => {
    if (mounted) boostAndroidWindowFrameRate();
  }, [mounted]);
  useEffect(() => {
    if (visible) {
      setMounted(true);
      return;
    }
    let cancelled = false;
    const closing = sheet.current;
    void closing?.hide().then(() => {
      if (!cancelled) setMounted(false);
      else if (visibleRef.current && sheet.current === closing)
        void closing.expand();
    });
    return () => {
      cancelled = true;
    };
  }, [visible]);
  useEffect(() => {
    const closed = wasMounted.current && !mounted;
    wasMounted.current = mounted;
    if (closed && !visible) {
      const frame = requestAnimationFrame(() => onClosedRef.current?.());
      return () => cancelAnimationFrame(frame);
    }
  }, [mounted, visible]);
  const context = useMemo(
    () => ({
      height,
      expand: () => {
        void sheet.current?.expand();
      },
    }),
    [height],
  );
  if (!mounted) return null;
  return (
    <Host
      colorScheme={mode}
      seedColor={colors.textPrimary}
      style={{ position: "absolute", width }}
    >
      <ModalBottomSheet
        ref={sheet}
        skipPartiallyExpanded
        containerColor={colors.surfaceElevated}
        contentColor={colors.textPrimary}
        scrimColor={colors.overlay}
        onDismissRequest={() => {
          presentation.markCloseRequested();
          onClose();
        }}
      >
        <RNHostView matchContents={{ vertical: true }}>
          <GestureHandlerRootView style={{ maxHeight: height }}>
            <PaneViewportProvider value={{ width, height }}>
              <NativeSheetContext.Provider value={context}>
                {children}
              </NativeSheetContext.Provider>
            </PaneViewportProvider>
          </GestureHandlerRootView>
        </RNHostView>
      </ModalBottomSheet>
    </Host>
  );
}
