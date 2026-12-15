import { nativeWallpaperHeader } from '@/platform/chrome/nativeWallpaperHeader';
import { useWallpaperReadingSurface } from '@/theme/useWallpaperReadingSurface';
import { useWallpaper } from '@/theme/wallpaper';
import { SystemNavigationBack, useSystemNavigationBack } from '@/platform/chrome/SystemNavigationBack';
import { useMemo, type ReactNode } from 'react';
import { Keyboard, Platform, Pressable, StyleSheet, View } from 'react-native';
import { Stack } from 'expo-router';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { Settings2 } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { NativeChromeBackButton } from '@/platform/chrome/NativeChromeBackButton';
import { fontWeight, iconSize, iconStroke, lineHeight, navigationChrome, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { HomeHeaderGlassButton } from './HomeHeaderGlassButton';

export const CHAT_HEADER_MARK_SIZE = 32;
export const CHAT_HEADER_MIN_HEIGHT = 52;
export const CHAT_HEADER_GLYPH_STROKE = iconStroke.medium;
export const CHAT_HEADER_BLUR_FADE_INSIDE = 0;

export function ChatIdentityHeader({
  nativeHeader = false, routeOwnsBackdrop = false, showBack = true, accessory, additionalAccessory, mark, title, titleBadge, subtitle, identityLabel, identityHint, controlsReady = true, onBack, onOpenSettings, onOpenIdentity, settingsLabel, testIDPrefix, settingsTestID,
}: {
  nativeHeader?: boolean;
  routeOwnsBackdrop?: boolean;
  showBack?: boolean;
  accessory?: ReactNode;
  additionalAccessory?: ReactNode;
  mark: ReactNode;
  title: string;
  titleBadge?: ReactNode;
  subtitle: ReactNode;
  identityLabel: string;
  identityHint?: string;
  controlsReady?: boolean;
  onBack(): void;
  onOpenSettings?(): void;
  onOpenIdentity?(): void;
  settingsLabel?: string;
  testIDPrefix: string;
  settingsTestID?: string;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const readingSurface = useWallpaperReadingSurface(useWallpaper());
  const systemRail = useSystemNavigationBack();
  const rail = systemRail && showBack;
  const settings = !!onOpenSettings;
  const wrapActions = !!additionalAccessory && !!accessory && settings && showBack && !rail && !nativeHeader && Platform.OS === 'android';
  const open = () => { if (controlsReady && onOpenSettings) { Keyboard.dismiss(); onOpenSettings(); } };
  const identityAction = onOpenIdentity ?? onOpenSettings;
  const openIdentity = () => { if (controlsReady && identityAction) { Keyboard.dismiss(); identityAction(); } };
  const back = showBack ? <NativeChromeBackButton testID={`${testIDPrefix}.back`} label={t('shared.back')} onPress={() => { Keyboard.dismiss(); onBack(); }} /> : null;
  const identity = <Pressable style={({ pressed }) => [styles.identity,
      wrapActions && { minWidth: navigationChrome.target * (titleBadge ? 3 : 2) }, pressed && styles.pressed]} accessibilityRole={identityAction ? 'button' : 'header'}
      accessibilityLabel={identityLabel} accessibilityHint={identityAction ? identityHint : undefined}
      accessibilityState={identityAction ? { disabled: !controlsReady } : undefined}
      disabled={!controlsReady || !identityAction} onPress={openIdentity} testID={`${testIDPrefix}.identity`}>
      {mark ? <View style={styles.mark}>{mark}</View> : null}
      <View style={styles.identityText}>
        {titleBadge ? <View style={styles.titleRow}>
          <Text numberOfLines={1} style={[styles.title, styles.titleFlexible]}>{title}</Text>
          {titleBadge}
        </View> : <Text numberOfLines={1} style={styles.title}>{title}</Text>}
        {typeof subtitle === 'string' ? <Text numberOfLines={1} style={styles.subtitle}>{subtitle}</Text> : subtitle}
      </View>
    </Pressable>;
  const actions = <>{additionalAccessory}{accessory}{settings ? <HomeHeaderGlassButton testID={settingsTestID ?? `${testIDPrefix}.settings`} disabled={!controlsReady} accessibilityLabel={settingsLabel ?? ''} onPress={open}>
      <Settings2 size={iconSize.lg} strokeWidth={CHAT_HEADER_GLYPH_STROKE} color={colors.textPrimary} />
    </HomeHeaderGlassButton> : null}</>;
  if (rail) return <>
    <SystemNavigationBack label={t('shared.back')} onPress={() => { Keyboard.dismiss(); onBack(); }} />
    {settings ? <Stack.Toolbar placement="right">
      <Stack.Toolbar.Button icon="slider.horizontal.3" accessibilityLabel={settingsLabel ?? ''}
        disabled={!controlsReady} onPress={open} />
    </Stack.Toolbar> : null}
    <View style={[styles.header, readingSurface]} testID={`${testIDPrefix}.header`}>{identity}{additionalAccessory}{accessory}</View>
  </>;
  if (nativeHeader) return <NativeChatHeader readingSurface={routeOwnsBackdrop ? undefined : readingSurface} identity={identity} back={back} actions={actions} actionCount={Number(settings) + Number(!!accessory) + Number(!!additionalAccessory)} />;
  return <View style={[styles.header, readingSurface, wrapActions && styles.wrappingHeader]} testID={`${testIDPrefix}.header`}>
    {back}{identity}{wrapActions ? <View style={styles.actions}>{actions}</View> : actions}
  </View>;
}

function NativeChatHeader({ identity, back, actions, actionCount, readingSurface }: {
  readingSurface: ReturnType<typeof useWallpaperReadingSurface>;
  identity: ReactNode; back: ReactNode; actions: ReactNode; actionCount: number;
}) {
  const { colors, mode } = useTheme();
  const window = useAdaptiveWindow();
  const insets = window.insets;
  const trailingWidth = actionCount * navigationChrome.target + Math.max(0, actionCount - 1) * spacing.md;
  const width = Math.max(0, Math.min(240, window.width - insets.left - insets.right - spacing.lg * 4
    - (back ? navigationChrome.target + spacing.md : 0) - trailingWidth));
  const options = useMemo(() => ({ headerShown: true, ...nativeWallpaperHeader(readingSurface, mode), headerShadowVisible: false,
    headerBackVisible: false, headerTintColor: colors.textPrimary,
    headerTitle: '',
  }), [colors.textPrimary, mode, readingSurface]);
  return <>
    <Stack.Screen options={options} />
    <Stack.Toolbar placement="left"><Stack.Toolbar.View hidesSharedBackground>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md }}>
        {back}<View style={{ width, height: navigationChrome.target }}>{identity}</View>
      </View>
    </Stack.Toolbar.View></Stack.Toolbar>
    {actionCount > 0 ? <Stack.Toolbar placement="right"><Stack.Toolbar.View hidesSharedBackground>
      <View style={{ flexDirection: 'row', gap: spacing.md }}>{actions}</View>
    </Stack.Toolbar.View></Stack.Toolbar> : null}
  </>;
}

export function ChatIdentitySubtitle({ children }: { children: string }) {
  const styles = useThemedStyles(makeStyles);
  return <Text numberOfLines={1} style={[styles.subtitle, styles.subtitleFlexible]}>{children}</Text>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', minHeight: CHAT_HEADER_MIN_HEIGHT, gap: spacing.md, paddingHorizontal: spacing.lg },
  wrappingHeader: { flexWrap: 'wrap', rowGap: 0, justifyContent: 'flex-end', alignContent: 'center' },
  actions: { flexDirection: 'row', gap: spacing.md },
  identity: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', minHeight: 44, gap: spacing.sm + 2 },
  pressed: { opacity: 0.72 },
  mark: { width: CHAT_HEADER_MARK_SIZE, height: CHAT_HEADER_MARK_SIZE },
  identityText: { flex: 1, minWidth: 0 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  title: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.semibold },
  titleFlexible: { flexShrink: 1 },
  subtitle: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  subtitleFlexible: { flexShrink: 1 },
});
