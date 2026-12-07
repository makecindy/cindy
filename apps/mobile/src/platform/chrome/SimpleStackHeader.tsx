import { nativeWallpaperHeader } from "./nativeWallpaperHeader";
import { Stack } from "expo-router";
import { useTranslation } from 'react-i18next';
import { QuietSyncIndicator } from '@/components/QuietSyncIndicator';
import type { ReactNode } from "react";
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
import type { WallpaperChoice } from "@/theme/wallpaper";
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
  const { colors, mode } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeNativeTitleStyles);

  const navigationSurface = useWallpaperReadingSurface(wallpaper);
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
    <Stack.Screen
      options={{
        headerShown: true,
        headerShadowVisible: false,
        headerBackVisible: false,
        ...(scrollEdge ? nativeWallpaperHeader(navigationSurface, mode) : {
          headerTransparent: false, headerBlurEffect: undefined, headerStyle: { backgroundColor: colors.surface },
        }),
        scrollEdgeEffects: scrollEdge
          ? { bottom: "soft", left: "hidden", right: "hidden", top: "soft" }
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
      }}
    />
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
