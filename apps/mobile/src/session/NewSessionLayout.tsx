import { useCallback, useMemo, type ReactNode, type RefObject } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, type SharedValue } from "react-native-reanimated";
import {
  PaneViewportProvider,
  useAdaptiveWindow,
} from "@/platform/AdaptiveWindowContext";
import { useTheme } from "@/theme";
import { wallpaperStatusBarFill } from "@/theme/wallpaper";
import { WallpaperBackdrop, type WallpaperStatusBarProps } from "@/theme/WallpaperBackdrop";
import { MessageHistoryOverlay } from "./RecentMessageHistories";
import { useSessionPaneLayout } from "./ResidentHomeList";
import { PaneBody, useSessionPaneMotion } from "./sessionPaneMotion";
import { SessionListDrawer } from "./SessionListDrawer";

function SlidingSidebarStatusBar({ edge, height, fill }: {
  edge: SharedValue<number>; height: number; fill: string;
}) {
  const width = useAnimatedStyle(() => ({ width: Math.max(0, edge.value) }));
  return <Animated.View testID="newSession.sidebarStatusBar" style={[width, { height, backgroundColor: fill }]} />;
}

function NewSessionStatusBar({ height, fill, visibility }: WallpaperStatusBarProps) {
  const pane = useSessionPaneLayout();
  const motion = useSessionPaneMotion();
  const { colors, mode } = useTheme();
  const tint = wallpaperStatusBarFill(colors.surface, mode, visibility);
  if (!pane.persistent && !tint) return null;
  return (
    <View style={styles.statusBar}>
      {pane.persistent && (motion
        ? <SlidingSidebarStatusBar edge={motion.edge} height={height} fill={fill} />
        : pane.sidebarWidth > 0 && <View testID="newSession.sidebarStatusBar" style={{ width: pane.sidebarWidth, height, backgroundColor: fill }} />)}
      {tint && <View testID="wallpaper.statusBar" style={{
        flex: 1, height: height * 2,
        experimental_backgroundImage: `linear-gradient(180deg, ${tint} 0%, ${tint} 50%, ${colors.surface}00 100%)`,
      }} />}
    </View>
  );
}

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
    (action: () => boolean | void) => creatingRef.current ? false : action(),
    [creatingRef],
  );
  const viewport = useMemo(
    () => ({
      ...pane.detail,
      height: window.height,
    }),
    [
      pane.detail.x,
      pane.detail.y,
      pane.detail.width,
      pane.detail.height,
      window.height,
    ],
  );

  return (
    <View style={[styles.root, { backgroundColor: colors.surface }]}>
      <WallpaperBackdrop StatusBar={NewSessionStatusBar} />
      <PaneViewportProvider value={viewport}>
        <PaneBody
          active={pane.persistent}
          detail={pane.detail}
          windowWidth={window.width}
          live
          style={styles.root}
        >
          {children}
        </PaneBody>
      </PaneViewportProvider>
      <MessageHistoryOverlay enabled={false}>
        <SessionListDrawer
          currentSessionId=""
          persistent={pane.persistent}
          open={pane.persistent && !pane.sidebarCollapsed}
          width={pane.sidebarWidth}
          onClose={ignoreClose}
          runNavigation={runNavigation}
        />
      </MessageHistoryOverlay>
    </View>
  );
}

const ignoreClose = () => undefined;
const styles = StyleSheet.create({
  root: { flex: 1 },
  statusBar: { flexDirection: "row" },
});
