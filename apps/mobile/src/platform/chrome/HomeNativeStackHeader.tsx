import { memo, useCallback, useState, type ReactNode } from "react";
import { Stack } from "expo-router";
import { centeredHomeTitleWidth, HomeStackHeader } from "./HomeStackHeader";
import { homeDisplayIcon } from "./homeDisplayIcon";
import { nativeToolbarMenuItems } from "./nativeToolbarMenuItems";
import { AnimationVisibilityProvider, useAnimationVisibility } from "@/hooks/useLoopingAnimation";
import { QuietSyncIndicator } from '@/components/QuietSyncIndicator';
import { useDelayedConnectionNotice } from '@/components/ConnectionNoticeOverlay';
import { ChevronDown } from "lucide-react-native";
import { Pressable, StyleSheet, View, type LayoutChangeEvent } from "react-native";
import { useSafeAreaFrame, useSafeAreaInsets } from "react-native-safe-area-context";
import { Text } from "@/components/AppText";
import {
  type NativePullDownAction,
} from "@/platform/chrome/NativePullDownMenu";
import { usesNativeStackHeader } from "@/platform/chrome/SimpleStackHeader";
import {
  fontWeight,
  iconSize,
  iconStroke,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import { lineHeight, navigationChrome, spacing } from "@/theme/tokens";

let lastMenuRight: number | null = null;

export const HomeNativeStackHeader = memo(function HomeNativeStackHeader({
  displayA11y,
  displayActions,
  menuA11y,
  menuAvatar,
  onDisplayAction,
  onOpenDeviceMenu,
  onOpenMenu,
  onOpenRemoteDesktop,
  remoteDesktopA11y,
  showRemoteGuide,
  syncing = false,
  keepMenuTopLeft = false,
  statusRowReserve = 0,
  title,
  titleA11y,
}: {
  displayA11y: string;
  displayActions: readonly NativePullDownAction[];
  menuA11y: string;
  menuAvatar?: { artwork: ReactNode; value: string };
  onDisplayAction(id: string): void;
  onOpenDeviceMenu(): void;
  onOpenMenu(): void;
  onOpenRemoteDesktop?: () => void;
  remoteDesktopA11y: string;
  showRemoteGuide: boolean;
  syncing?: boolean;
  keepMenuTopLeft?: boolean;
  statusRowReserve?: number;
  title: string;
  titleA11y: string;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { width } = useSafeAreaFrame();
  const insets = useSafeAreaInsets();
  const barWidth = width - insets.left - insets.right;
  const trailingItems = showRemoteGuide ? 0 : onOpenRemoteDesktop ? 2 : 1;
  const reserve = Math.max(0, statusRowReserve);
  const mirroredWidth = centeredHomeTitleWidth(barWidth - reserve * 2, trailingItems);
  const gapWidth = Math.max(navigationChrome.target, Math.min(360,
    barWidth - reserve - navigationChrome.target * (1 + trailingItems) - spacing.lg * 4 - spacing.xs));
  const asymmetric = trailingItems > 1 || (trailingItems > 0 && reserve > 0);
  const [naturalWidth, setNaturalWidth] = useState<number | null>(null);
  const syncVisible = useDelayedConnectionNotice(syncing);
  const pinnedTrailing = asymmetric
    && naturalWidth != null
    && naturalWidth > mirroredWidth - spacing.xs * 2;
  const titleWidth = showRemoteGuide ? Math.min(220, mirroredWidth)
    : asymmetric && !pinnedTrailing ? mirroredWidth : gapWidth;
  const sideTitle = keepMenuTopLeft && !showRemoteGuide;
  const animationVisible = useAnimationVisibility();
  const sideRequest = Math.max(navigationChrome.target, Math.min(360,
    barWidth - navigationChrome.target - spacing.lg * 4 - spacing.xs));
  const [sideLayoutWidth, setSideLayoutWidth] = useState<number | null>(null);
  const sideWidth = sideLayoutWidth ?? sideRequest;
  const onSideLayout = useCallback((event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout.width;
    if (next > 0) setSideLayoutWidth((prev) => prev != null && Math.abs(prev - next) < 0.5 ? prev : next);
  }, []);
  const [menuRight, setMenuRight] = useState<number | null>(() => lastMenuRight);
  const onMenuFrame = useCallback((x: number, w: number) => {
    if (x < 0 || x + w > width / 2) return;
    lastMenuRight = x + w;
    setMenuRight((prev) => prev != null && Math.abs(prev - (x + w)) < 0.5 ? prev : x + w);
  }, [width]);
  const sideContent = naturalWidth == null ? null : naturalWidth + spacing.xs * 2;
  const contentRight = width - insets.right;
  const sideLeft = contentRight - sideWidth;
  const sideHugLeft = menuRight == null ? sideLeft : Math.min(sideLeft, menuRight + spacing.md);
  const sideOffset = sideContent == null ? 0 : Math.max(
    Math.max(sideHugLeft, Math.min((insets.left + contentRight - sideContent) / 2, contentRight - sideContent)),
    sideLeft + navigationChrome.target - sideContent) - sideLeft;

  if (!usesNativeStackHeader()) return null;

  const titleNode = showRemoteGuide ? (
    <View style={styles.titleHit} testID="devices.title">
      <Text numberOfLines={1} style={styles.title}>
        Cindy
      </Text>
    </View>
  ) : (
      <Pressable
        accessibilityLabel={titleA11y}
        accessibilityRole="button"
        onPress={onOpenDeviceMenu}
        style={({ pressed }) => [styles.titleHit,
          sideTitle ? [styles.titleHitLeading,
            { marginLeft: Math.min(0, sideOffset), paddingLeft: spacing.xs + Math.max(0, sideOffset) }]
            : pinnedTrailing && styles.titleHitTrailing,
          pressed && styles.pressed]}
        testID="devices.title"
      >
        <View style={styles.titleCluster}>
          <Text numberOfLines={1} style={styles.title}>
            {title}
          </Text>
          <ChevronDown
            color={colors.textSecondary}
            size={iconSize.xs}
            strokeWidth={iconStroke.medium}
          />
          <QuietSyncIndicator active={syncVisible} immediate />
        </View>
      </Pressable>
  );
  const titleMeasure = showRemoteGuide ? null : (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={styles.titleMeasureBox}
    >
      <View
        onLayout={(event) => setNaturalWidth(event.nativeEvent.layout.width)}
        style={styles.titleMeasureRow}
      >
        <Text numberOfLines={1} style={styles.title}>
          {title}
        </Text>
        <ChevronDown size={iconSize.xs} strokeWidth={iconStroke.medium} />
        {syncVisible ? <View style={styles.titleMeasureSync} /> : null}
      </View>
    </View>
  );

  return (
    <HomeStackHeader menuA11y={menuA11y} menuAvatar={menuAvatar} menuTestID="home.chromeMenu" onOpenMenu={onOpenMenu}
      keepMenuTopLeft={keepMenuTopLeft}
      onMenuFrame={sideTitle ? onMenuFrame : undefined}
      title={sideTitle ? null : <View style={[styles.titleFrame, { width: titleWidth }]}>{titleMeasure}{titleNode}</View>}>
      {showRemoteGuide ? null : (
        <Stack.Toolbar placement="right">
          {sideTitle ? (
            <Stack.Toolbar.View hidesSharedBackground>
              <AnimationVisibilityProvider visible={animationVisible}>
                <View onLayout={onSideLayout} style={[styles.titleFrame, { width: sideRequest }]}>
                  {titleMeasure}{titleNode}
                </View>
              </AnimationVisibilityProvider>
            </Stack.Toolbar.View>
          ) : null}
          {onOpenRemoteDesktop ? <Stack.Toolbar.Button icon={require("../../../assets/navigation/monitor.png")} iconRenderingMode="template"
            accessibilityLabel={remoteDesktopA11y} onPress={onOpenRemoteDesktop} /> : null}
          <Stack.Toolbar.Menu
            icon={homeDisplayIcon}
            iconRenderingMode="template"
            accessibilityLabel={displayA11y}
          >
            {nativeToolbarMenuItems(displayActions, onDisplayAction)}
          </Stack.Toolbar.Menu>
        </Stack.Toolbar>
      )}
    </HomeStackHeader>
  );
});

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    pressed: { opacity: 0.72 },
    titleFrame: {
      flexShrink: 1,
      justifyContent: "center",
      height: navigationChrome.target,
    },
    title: {
      color: colors.textPrimary,
      flexShrink: 1,
      fontSize: typeScale.title,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.title,
    },
    titleCluster: {
      alignItems: "center",
      flexDirection: "row",
      flexShrink: 1,
      gap: spacing.xs,
      maxWidth: "100%",
      minWidth: 0,
    },
    titleHit: {
      paddingHorizontal: spacing.xs,
      alignItems: "center",
      justifyContent: "center",
      minHeight: 44,
      minWidth: 44,
    },
    titleHitLeading: { alignItems: "flex-start" },
    titleHitTrailing: { alignItems: "flex-end" },
    titleMeasureBox: {
      left: 0,
      opacity: 0,
      position: "absolute",
      top: 0,
      width: 2000,
    },
    titleMeasureRow: {
      alignItems: "center",
      alignSelf: "flex-start",
      flexDirection: "row",
      gap: spacing.xs,
    },
    titleMeasureSync: { height: iconSize.md, width: iconSize.md },
  });
