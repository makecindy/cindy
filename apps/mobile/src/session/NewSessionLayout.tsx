import { useCallback, useMemo, type ReactNode, type RefObject } from "react";
import { Platform, StyleSheet, View } from "react-native";
import {
  PaneViewportProvider,
  useAdaptiveWindow,
} from "@/platform/AdaptiveWindowContext";
import { windowDivision } from "@/platform/windowGeometry";
import { useTheme } from "@/theme";
import { WallpaperBackdrop } from "@/theme/WallpaperBackdrop";
import { MessageHistoryOverlay } from "./RecentMessageHistories";
import { useSessionPaneLayout } from "./ResidentHomeList";
import { SessionListDrawer } from "./SessionListDrawer";

export function NewSessionLayout({
  children,
  creatingRef,
}: {
  children: ReactNode;
  creatingRef: RefObject<boolean>;
}) {
  const window = useAdaptiveWindow();
  const pane = useSessionPaneLayout();
  const { colors } = useTheme();
  const runNavigation = useCallback(
    (action: () => void) => {
      if (!creatingRef.current) action();
    },
    [creatingRef],
  );
  // A separating hinge is still there when the sidebar no longer fits.
  const fold = Platform.OS === "android" && !pane.persistent && window.regions?.length
    ? windowDivision(window) : null;
  const detail = fold?.axis === "vertical"
    ? (fold.first.width > fold.second.width ? fold.first : fold.second)
    : pane.detail;
  // Only the single-pane new task screen applies horizontal safe insets itself.
  const frame = pane.persistent ? { x: 0, width: window.width } : pane.detail;
  const marginLeft = detail.x - frame.x;
  const marginRight = Math.max(0, frame.width - marginLeft - detail.width);
  const viewport = useMemo(
    () => ({ x: detail.x, y: detail.y, width: detail.width, height: window.height }),
    [detail.x, detail.y, detail.width, window.height],
  );

  return (
    <View style={[styles.root, { backgroundColor: colors.surface }]}>
      <WallpaperBackdrop />
      <PaneViewportProvider value={viewport}>
        <View style={[styles.root, { marginLeft, marginRight }]}>
          {children}
        </View>
      </PaneViewportProvider>
      <MessageHistoryOverlay enabled={false}>
        <SessionListDrawer
          currentSessionId=""
          persistent={pane.persistent}
          open={pane.persistent}
          width={pane.sidebarWidth}
          onClose={ignoreClose}
          runNavigation={runNavigation}
        />
      </MessageHistoryOverlay>
    </View>
  );
}

const ignoreClose = () => undefined;
const styles = StyleSheet.create({ root: { flex: 1 } });
