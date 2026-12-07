import { useWallpaperNavigationSurface } from '@/platform/chrome/useWallpaperNavigationSurface';
import { useRouter } from 'expo-router';
import { createContext, useContext, type ReactNode } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Text } from '@/components/AppText';
import { SimpleStackHeader, simpleScrollInsetProps, simpleScrollScreenSafeAreaEdges } from '@/platform/chrome';
import { NativeChromeBackButton } from '@/platform/chrome/NativeChromeBackButton';
import { SettingsCardFill } from '@/session/SettingsGroupRows';
import { SessionHeaderNativeBlur } from '@/session/SessionHeaderNativeControls';
import { useOptionalHeaderHeight } from '@/session/useOptionalHeaderHeight';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, navigationChrome, spacing, typeScale } from '@/theme/tokens';
import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';
import { useAppWallpaper, wallpaperRaisedFill } from '@/theme/wallpaper';
import { goBackGuarded } from '@/utils/backGuard';
import { useMobileVoiceFloatingTopInset } from '@/voice-call/mobileVoiceCallStore';
import { useTranslation } from 'react-i18next';

/** Settings cards stop growing here, so wide windows keep a readable line length. */
export const SETTINGS_CONTENT_MAX_WIDTH = 720;

/**
 * True inside the detail column of the wide-window settings split. A page there
 * shares the settings screen's wallpaper and navigation; it draws only its own
 * title row and content.
 */
const SettingsPaneContext = createContext(false);
export const SettingsPaneProvider = SettingsPaneContext.Provider;

/**
 * Title row for one column of the settings split, the in-page counterpart of a
 * navigation bar: an optional back button, a centered title and an optional action.
 */
export function SettingsPaneHeader({
  backTestID,
  onBack,
  right,
  title,
  titleTestID,
}: {
  backTestID?: string;
  onBack?: () => void;
  right?: ReactNode;
  title: string;
  titleTestID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  const navigationSurface = useWallpaperNavigationSurface(useAppWallpaper());
  return (
    <View style={[styles.paneHeader, navigationSurface]}>
      <View style={styles.paneHeaderSide}>
        {onBack ? <NativeChromeBackButton label={t('shared.back')} onPress={onBack} testID={backTestID ?? 'settings.pane.back'} /> : null}
      </View>
      <Text accessibilityRole="header" numberOfLines={1} style={styles.paneTitle} testID={titleTestID}>{title}</Text>
      <View style={[styles.paneHeaderSide, styles.paneHeaderRight]}>{right}</View>
    </View>
  );
}

/**
 * Shared frame for second-level settings pages: the same wallpaper, header, card
 * fill and spacing as the settings home, so moving a group here changes nothing
 * but where it lives. `overlays` render outside the scroll view (picker sheets).
 * In the wide-window split the same page renders as the detail column instead.
 */
export function SettingsSubpage({
  children,
  headerRight,
  keyboardShouldPersistTaps,
  overlays,
  testID,
  title,
}: {
  children: ReactNode;
  headerRight?: ReactNode;
  keyboardShouldPersistTaps?: 'always' | 'handled' | 'never';
  overlays?: ReactNode;
  /** Prefix for `.screen`, `.backButton`, `.title` and `.scroll`. */
  testID: string;
  title: string;
}) {
  const embedded = useContext(SettingsPaneContext);
  const styles = useThemedStyles(makeStyles);
  const floatingTopInset = useMobileVoiceFloatingTopInset();
  const scroll = (
    <ScrollView
      {...simpleScrollInsetProps}
      contentContainerStyle={[
        styles.content,
        floatingTopInset > 0 && !embedded && { paddingTop: spacing.lg + floatingTopInset },
      ]}
      keyboardShouldPersistTaps={keyboardShouldPersistTaps}
      testID={`${testID}.scroll`}
    >
      {children}
    </ScrollView>
  );
  if (embedded) {
    return (
      <View style={styles.pane} testID={`${testID}.screen`}>
        <SettingsPaneHeader right={headerRight} title={title} titleTestID={`${testID}.title`} />
        {scroll}
        {overlays}
      </View>
    );
  }
  return (
    <SettingsSubpageScreen headerRight={headerRight} overlays={overlays} testID={testID} title={title}>
      {scroll}
    </SettingsSubpageScreen>
  );
}

function SettingsSubpageScreen({ children, headerRight, overlays, testID, title }: {
  children: ReactNode; headerRight?: ReactNode; overlays?: ReactNode; testID: string; title: string;
}) {
  const router = useRouter();
  const styles = useThemedStyles(makeStyles);
  const { colors, mode } = useTheme();
  const appWallpaper = useAppWallpaper();
  const { selected: wallpaper, appearance } = appWallpaper;
  const headerHeight = useOptionalHeaderHeight();
  return (
    <SafeAreaView edges={simpleScrollScreenSafeAreaEdges()} style={styles.safeArea} testID={`${testID}.screen`}>
      <WallpaperBackdrop scope="app" />
      <SimpleStackHeader
        wallpaper={appWallpaper}
        scrollEdge
        backTestID={`${testID}.backButton`}
        onBack={() => goBackGuarded(router)}
        right={headerRight}
        title={title}
        titleTestID={`${testID}.title`}
      />
      <SettingsCardFill.Provider value={wallpaper === 'none' ? undefined : wallpaperRaisedFill(colors.surfaceElevated, mode, appearance)}>
        {children}
      </SettingsCardFill.Provider>
      {wallpaper !== 'none' && headerHeight > 0 && <SessionHeaderNativeBlur height={headerHeight} />}
      {overlays}
    </SafeAreaView>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  safeArea: { backgroundColor: colors.surface, flex: 1 },
  pane: { flex: 1 },
  content: {
    alignSelf: 'center',
    gap: spacing.xl,
    maxWidth: SETTINGS_CONTENT_MAX_WIDTH,
    paddingBottom: spacing.xxl,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    width: '100%',
  },
  paneHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: navigationChrome.target + spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
  },
  paneHeaderSide: { alignItems: 'flex-start', minWidth: navigationChrome.target },
  paneHeaderRight: { alignItems: 'flex-end' },
  paneTitle: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.body,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.body,
    textAlign: 'center',
  },
});
