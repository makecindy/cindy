import { Stack } from "expo-router";
import { useTranslation } from 'react-i18next';
import { QuietSyncIndicator } from '@/components/QuietSyncIndicator';
import { useMemo, type ReactNode } from "react";
import { Platform, StyleSheet, View } from "react-native";
import type { Edge } from "react-native-safe-area-context";
import { Text } from "@/components/AppText";
import {
  MainWindowActionButton,
  ScreenHeader,
  type MainWindowAction,
} from "@/components/MobilePrimitives";
import {
  fontWeight,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import { useWallpaperReadingSurface } from "@/theme/useWallpaperReadingSurface";
import { isWallpaperActive, type WallpaperChoice } from "@/theme/wallpaper";
import { SessionHeaderNativeBlur } from "@/session/SessionHeaderNativeControls";
import { useOptionalHeaderHeight } from "@/session/useOptionalHeaderHeight";
import { lineHeight } from "@/theme/tokens";

export function usesNativeStackHeader(): boolean {
  return Platform.OS === "ios";
}

export function simpleScreenSafeAreaEdges(): readonly Edge[] | undefined {
  return Platform.OS === "ios" ? ["left", "right", "bottom"] : undefined;
}

export function simpleScrollScreenSafeAreaEdges(): readonly Edge[] | undefined {
  return Platform.OS === "ios" ? ["left", "right"] : undefined;
}

export const simpleScrollInsetProps = Platform.OS === "ios"
  ? { automaticallyAdjustsScrollIndicatorInsets: true, contentInsetAdjustmentBehavior: "automatic" as const }
  : {};

export function SimpleStackHeader({
  action,
  right,
  rightToolbar,
  backTestID,
  onBack,
  title,
  titleTestID,
  syncing,
  wallpaper,
  scrollEdge = false,
}: {
  action?: MainWindowAction;
  right?: ReactNode;
  rightToolbar?: ReactNode;
  backTestID?: string;
  eyebrow?: string;
  onBack?: () => void;
  subtitle?: string | null;
  title: string;
  titleTestID?: string;
  syncing?: boolean;
  scrollEdge?: boolean;
  wallpaper?: WallpaperChoice;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeNativeTitleStyles);

  const navigationSurface = useWallpaperReadingSurface(wallpaper);
  const wallpaperVisible = Boolean(wallpaper && isWallpaperActive(wallpaper.selected, wallpaper.appearance));
  const headerHeight = useOptionalHeaderHeight();

  const screenOptions = useMemo(
    () => ({
      headerShown: true,
      headerShadowVisible: false,
      headerBackVisible: false,
      headerTransparent: scrollEdge,
      headerBlurEffect: undefined,
      headerStyle: { backgroundColor: scrollEdge ? "transparent" : colors.surface },
      scrollEdgeEffects: scrollEdge
        ? { bottom: "soft" as const, left: "hidden" as const, right: "hidden" as const, top: "soft" as const }
        : undefined,
      headerTintColor: colors.textPrimary,
      headerTitle: () => (
        <View style={styles.wrap} testID={titleTestID}>
          <Text numberOfLines={1} style={styles.title}>
            {title}
          </Text>
          {syncing !== undefined ? <QuietSyncIndicator active={syncing} /> : null}
        </View>
      ),
      headerRight: right ? () => right : action
        ? () => <MainWindowActionButton action={action} density="compact" />
        : undefined,
    }),
    [
      action,
      colors.surface,
      colors.textPrimary,
      right,
      scrollEdge,
      styles.title,
      styles.wrap,
      syncing,
      title,
      titleTestID,
    ],
  );

  if (!usesNativeStackHeader()) {
    return (
      <ScreenHeader
        style={navigationSurface}
        action={action}
        right={right}
        backTestID={backTestID}
        onBack={onBack}
        title={title}
        titleTestID={titleTestID}
        syncing={syncing}
      />
    );
  }

  return (
    <>
    <Stack.Screen options={screenOptions} />
    {scrollEdge && wallpaperVisible && headerHeight > 0 ? <SessionHeaderNativeBlur height={headerHeight} /> : null}
    {rightToolbar}
    {onBack ? <Stack.Toolbar placement="left">
      <Stack.Toolbar.Button icon="chevron.backward" onPress={onBack} accessibilityLabel={t('shared.back')} />
    </Stack.Toolbar> : null}
    </>
  );
}

const makeNativeTitleStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    wrap: {
      flexDirection: 'row',
      alignItems: "center",
      maxWidth: 220,
    },
    title: {
      flexShrink: 1,
      color: colors.textPrimary,
      fontSize: typeScale.body,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.body,
    },
  });
