import { useRef, useState } from 'react';
import { ActivityIndicator, Alert, Image, Pressable, ScrollView, StyleSheet, View, type GestureResponderEvent } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Ban, Check, Ellipsis, ImagePlus, Smartphone } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { MainWindowOptionButton } from '@/components/MobilePrimitives';
import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { NativePullDownMenu, SimpleStackHeader, simpleScrollInsetProps, simpleScrollScreenSafeAreaEdges, usesNativePullDownMenu } from '@/platform/chrome';
import { ActionInfoRow, SettingsCardFill, SettingsGroup, useSettingsRowStyles } from '@/session/SettingsGroupRows';
import { iconSize, radius, spacing, useTheme } from '@/theme';
import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';
import { hasBuiltinMobileParallax } from '@/theme/parallaxCdnCache';
import { useFocusedCompanionWallpaper } from '@/theme/useFocusedCompanionWallpaper';
import {
  defaultWallpaperAppearance,
  hasCustomWallpaperMotion,
  isWallpaperActive,
  resolveWallpaperMotionMode,
  wallpaperParallaxIntensity,
  wallpaperVisibility,
  useAppWallpaper,
  useCompanionWallpaper,
  wallpaperRaisedFill,
  wallpaperSources,
  type SceneId,
  type WallpaperChoice,
  type WallpaperId,
  type WallpaperMotionMode,
} from '@/theme/wallpaper';
import { useWallpaperAdjustment } from './useWallpaperAdjustment';
import { goBackGuarded } from '@/utils/backGuard';

const FOLLOW_APP_TILE = 'follow-app' as const;
type GalleryTileId = typeof FOLLOW_APP_TILE | 'none' | SceneId;

const appGallery: ('none' | SceneId)[] = ['none', ...Object.keys(wallpaperSources) as SceneId[]];
const buddyGallery: GalleryTileId[] = [FOLLOW_APP_TILE, ...appGallery];

export function WallpaperSettings({
  companionKey = null,
  companionName,
}: {
  companionKey?: string | null;
  companionName?: string;
} = {}) {
  const { t } = useTranslation();
  const { colors, mode } = useTheme();
  const router = useRouter();
  const row = useSettingsRowStyles();
  const isBuddyMode = Boolean(companionKey);
  useFocusedCompanionWallpaper(companionKey);

  const appController = useAppWallpaper();
  const buddyController = useCompanionWallpaper(companionKey);

  const isFollowingApp = isBuddyMode && buddyController.isFollowingApp;
  const selected: WallpaperId | null = isBuddyMode ? buddyController.selected : appController.selected;
  const currentMotion: WallpaperMotionMode = resolveWallpaperMotionMode(
    isBuddyMode ? buddyController : appController,
  );
  const custom = isBuddyMode ? buddyController.custom : appController.custom;
  const { appearance, setDraft, adjust } = useWallpaperAdjustment(appController, () =>
    Alert.alert(t('settings.appearance.wallpaper.title'), t('settings.appearance.wallpaper.saveFailed')));
  const previewChoice: WallpaperChoice = isBuddyMode
    ? buddyController.effectiveChoice
    : { ...appController, appearance };

  const select = isBuddyMode ? buddyController.select : appController.select;
  const importCustom = isBuddyMode ? buddyController.importCustom : appController.importCustom;
  const removeCustom = isBuddyMode ? buddyController.removeCustom : appController.removeCustom;

  const picking = useRef(false);
  const [busy, setBusy] = useState(false);
  const [galleryWidth, setGalleryWidth] = useState(0);
  const wide = galleryWidth >= 600;
  const columns = galleryWidth < 330 ? 2 : 3;
  const tileWidth = Math.floor((galleryWidth - (columns - 1) * spacing.md) / columns);
  const title = t('settings.appearance.wallpaper.title');
  const name = (id: WallpaperId) => t(`settings.appearance.wallpaper.options.${id}`);
  const followAppLabel = t('settings.appearance.wallpaper.followApp');
  const chooseLabel = t('settings.appearance.wallpaper.choose');
  const replaceLabel = t('settings.appearance.wallpaper.replace');
  const removeLabel = t('settings.appearance.wallpaper.remove');
  const hasMotion = !isFollowingApp && selected !== null && (selected === 'custom' ? hasCustomWallpaperMotion(custom) : selected !== 'none');
  const supportsParallax =
    !isFollowingApp &&
    selected !== null &&
    (selected === 'custom'
      ? Boolean(custom?.parallaxScene)
      : selected !== 'none' &&
        (Boolean(wallpaperSources[selected].parallax) || hasBuiltinMobileParallax(selected)));
  const supportsVideo =
    !isFollowingApp &&
    selected !== null &&
    (selected === 'custom' ? Boolean(custom?.videoUri) : selected !== 'none');
  const motionOptions: WallpaperMotionMode[] = [
    'static',
    ...(supportsParallax ? (['parallax'] as const) : []),
    ...(supportsVideo ? (['dynamic'] as const) : []),
  ];
  const activeMotion: WallpaperMotionMode =
    currentMotion === 'parallax'
      ? supportsParallax
        ? 'parallax'
        : 'static'
      : currentMotion === 'dynamic'
        ? supportsVideo
          ? 'dynamic'
          : supportsParallax
            ? 'parallax'
            : 'static'
        : 'static';
  const parallaxSelected = supportsParallax && activeMotion === 'parallax';
  const appWallpaperName = name(appController.selected);
  const buddyFooter = isBuddyMode
    ? isFollowingApp
      ? t('settings.appearance.wallpaper.followAppHint', { name: appWallpaperName })
      : t('settings.appearance.wallpaper.companionHint', { name: companionName || '' })
    : undefined;

  const pick = async () => {
    if (picking.current) return;
    picking.current = true;
    setBusy(true);
    try {
      const picker = await import('expo-image-picker');
      const result = await picker.launchImageLibraryAsync({ mediaTypes: ['images', 'videos'], quality: 1 });
      if (!result.canceled && result.assets[0]) await importCustom(result.assets[0]);
    } catch (error) {
      Alert.alert(title, error instanceof Error && error.message === 'WALLPAPER_TOO_LARGE'
        ? t('settings.appearance.wallpaper.tooLarge') : t('settings.appearance.wallpaper.importFailed'));
    } finally { picking.current = false; setBusy(false); }
  };
  const apply = (id: WallpaperId, motion?: boolean | WallpaperMotionMode) => {
    void select(id, motion).catch(() => Alert.alert(title, t('settings.appearance.wallpaper.saveFailed')));
  };
  const applyFollowApp = () => {
    void buddyController.followApp().catch(() => Alert.alert(title, t('settings.appearance.wallpaper.saveFailed')));
  };
  const remove = () => {
    void removeCustom().catch(() => Alert.alert(title, t('settings.appearance.wallpaper.saveFailed')));
  };

  const gallery: GalleryTileId[] = isBuddyMode ? buddyGallery : appGallery;
  const backdropActive = previewChoice.selected !== 'none';
  const wallpaperVisible = isWallpaperActive(previewChoice.selected, previewChoice.appearance);

  const renderFollowAppThumbnail = () => {
    const appSelected = appController.selected;
    if (appSelected === 'custom' && appController.custom) {
      return <Image accessible={false} source={{ uri: appController.custom.imageUri }} style={styles.thumbnail} />;
    }
    if (appSelected !== 'none' && appSelected !== 'custom') {
      return <Image accessible={false} source={wide ? wallpaperSources[appSelected].image() : wallpaperSources[appSelected].tile()} style={styles.thumbnail} />;
    }
    return (
      <View style={[styles.thumbnail, styles.none, { backgroundColor: colors.surfaceChip }]}>
        <Smartphone size={iconSize.action} color={colors.textSecondary} />
      </View>
    );
  };

  return <SafeAreaView edges={simpleScrollScreenSafeAreaEdges()} style={[styles.screen, { backgroundColor: colors.surface }]}>
    <WallpaperBackdrop choice={previewChoice} />
    <SimpleStackHeader wallpaper={previewChoice} scrollEdge title={title} onBack={() => goBackGuarded(router, isBuddyMode ? '/' : '/settings')} />
    <ScrollView {...simpleScrollInsetProps} contentContainerStyle={styles.content} testID="settings.wallpaper.screen">
      <SettingsCardFill.Provider value={!wallpaperVisible ? undefined : wallpaperRaisedFill(colors.surfaceElevated, mode, previewChoice.appearance)}>
        <SettingsGroup footer={buddyFooter}>
          {custom ? (
            <View style={styles.customRow}>
              <Pressable accessibilityRole="radio" accessibilityLabel={name('custom')}
                accessibilityState={{ checked: !isFollowingApp && selected === 'custom', disabled: busy }} disabled={busy}
                onPress={() => apply('custom')} testID="settings.wallpaper.custom"
                style={({ pressed }) => [row.row, styles.customChoice, pressed && mobileInteractionStyles.pressed]}>
                <View style={row.rowLine}>
                  <Image accessible={false} source={{ uri: custom.imageUri }} style={styles.customPreview} />
                  <Text style={row.rowLabel}>{name('custom')}</Text>
                  {busy ? <ActivityIndicator accessibilityLabel={t('settings.appearance.wallpaper.importing')} /> :
                    !isFollowingApp && selected === 'custom' && <Check color={colors.textPrimary} size={iconSize.xl} />}
                </View>
              </Pressable>
              <NativePullDownMenu disabled={busy} actions={[
                { id: 'replace', title: replaceLabel, image: 'photo.on.rectangle' },
                { id: 'remove', title: removeLabel, image: 'trash', destructive: true },
              ]} onAction={action => { if (action === 'replace') void pick(); else if (action === 'remove') remove(); }}>
                <Pressable accessibilityRole="button" disabled={busy} accessibilityLabel={t('session.row.moreOptions')}
                  testID="settings.wallpaper.more" style={styles.more}
                  onPress={() => { if (!usesNativePullDownMenu()) Alert.alert(name('custom'), undefined, [
                    { text: replaceLabel, onPress: pick }, { text: removeLabel, style: 'destructive', onPress: remove },
                    { text: t('session.common.cancel'), style: 'cancel' },
                  ]); }}>
                  <Ellipsis color={colors.textSecondary} size={iconSize.xl} />
                </Pressable>
              </NativePullDownMenu>
            </View>
          ) : (
            <ActionInfoRow label={chooseLabel} accessibilityLabel={chooseLabel} onPress={pick} disabled={busy}
              lead={busy ? <ActivityIndicator accessibilityLabel={t('settings.appearance.wallpaper.importing')} /> : <ImagePlus color={colors.textPrimary} size={iconSize.xl} />}
              testID="settings.wallpaper.pick" />
          )}
        </SettingsGroup>
        <View accessibilityRole="radiogroup" accessibilityLabel={title} style={styles.gallery}
          onLayout={event => setGalleryWidth(event.nativeEvent.layout.width)}>
          {tileWidth > 0 && gallery.map(id => {
            const isFollowTile = id === FOLLOW_APP_TILE;
            const checked = isFollowTile ? isFollowingApp : (!isFollowingApp && selected === id);
            const tileLabel = isFollowTile ? followAppLabel : name(id);
            return <Pressable key={id} disabled={busy}
              accessibilityRole="radio" accessibilityLabel={tileLabel} accessibilityState={{ checked, disabled: busy }}
              testID={`settings.wallpaper.${id}`} onPress={() => (isFollowTile ? applyFollowApp() : apply(id))}
              style={({ pressed }) => [{ width: tileWidth }, styles.tile, pressed && mobileInteractionStyles.pressed]}>
              <View style={[styles.frame, { aspectRatio: wide ? 16 / 9 : 1, borderColor: checked ? colors.textPrimary : 'transparent' }]}>
                {isFollowTile ? renderFollowAppThumbnail()
                  : id === 'none' ? <View style={[styles.thumbnail, styles.none, { backgroundColor: colors.surfaceChip }]}>
                    <Ban size={iconSize.action} color={colors.textSecondary} />
                  </View> : <Image accessible={false} source={wide ? wallpaperSources[id].image() : wallpaperSources[id].tile()} style={styles.thumbnail} />}
                {checked && <View style={[styles.check, { backgroundColor: colors.cta }]}>
                  <Check size={iconSize.sm} color={colors.ctaText} />
                </View>}
              </View>
              <Text style={[row.rowLabel, styles.caption]}>{tileLabel}</Text>
            </Pressable>;
          })}
        </View>
        {hasMotion && selected && <SettingsGroup>
          <View style={[row.row, styles.motion]} accessibilityRole="radiogroup" accessibilityLabel={t('settings.appearance.wallpaper.motionLabel')}>
            <Text style={[row.rowLabel, styles.motionLabel]}>{t('settings.appearance.wallpaper.motionLabel')}</Text>
            <View style={styles.modes}>
              {motionOptions.map(option => <MainWindowOptionButton key={option}
                label={t(`settings.appearance.wallpaper.${option}`)} accessibilityRole="radio"
                accessibilityState={{ checked: activeMotion === option }} variant="segmented"
                disabled={busy} selected={activeMotion === option} onPress={() => apply(selected, option)}
                testID={`settings.wallpaper.${option}`} />)}
            </View>
          </View>
        </SettingsGroup>}
        {!isBuddyMode && backdropActive && <SettingsGroup>
          {parallaxSelected && <WallpaperAdjustment label={t('settings.appearance.wallpaper.parallaxIntensityLabel')} id="parallaxIntensity"
            value={wallpaperParallaxIntensity(appearance.parallaxIntensity)} max={200} disabled={appearance.visibility === 0}
            onPreview={value => setDraft(value === null ? null : { parallaxIntensity: value })}
            onCommit={value => adjust({ parallaxIntensity: value })} />}
          <WallpaperAdjustment label={t('settings.appearance.wallpaper.visibilityLabel')} id="visibility"
            value={wallpaperVisibility(appearance.visibility, mode)} max={100}
            onPreview={value => setDraft(value === null ? null : { visibility: value })}
            onCommit={value => adjust({ visibility: value })} />
          <WallpaperAdjustment label={t('settings.appearance.wallpaper.blurLabel')} id="blur"
            value={appearance.blur} max={20} disabled={appearance.visibility === 0}
            onPreview={value => setDraft(value === null ? null : { blur: value })}
            onCommit={value => adjust({ blur: value })} />
          <ActionInfoRow label={t('settings.appearance.userBubble.reset')}
            accessibilityLabel={t('settings.appearance.userBubble.reset')} chevron={false}
            onPress={() => adjust(defaultWallpaperAppearance)} testID="settings.wallpaper.resetAppearance" />
        </SettingsGroup>}
      </SettingsCardFill.Provider>
    </ScrollView>
  </SafeAreaView>;
}

function WallpaperAdjustment({ label, id, value, max, disabled = false, onPreview, onCommit }: {
  label: string; id: 'visibility' | 'blur' | 'parallaxIntensity'; value: number; max: number; disabled?: boolean;
  onPreview: (value: number | null) => void; onCommit: (value: number) => void;
}) {
  const { colors } = useTheme();
  const row = useSettingsRowStyles();
  const [width, setWidth] = useState(0);
  const thumb = 20;
  const track = Math.max(1, width - thumb);
  const clamp = (next: number) => Math.max(0, Math.min(max, Math.round(next)));
  const atTouch = (event: GestureResponderEvent) => clamp((event.nativeEvent.locationX - thumb / 2) * max / track);
  const valueText = id === 'visibility' || id === 'parallaxIntensity' ? `${value}%` : String(value);
  return <View style={row.row}>
    <View style={row.rowLine}>
      <Text style={row.rowLabel}>{label}</Text>
      <Text style={row.rowValue}>{valueText}</Text>
    </View>
    <View accessible accessibilityLabel={label} accessibilityRole="adjustable" accessibilityState={{ disabled }}
      accessibilityValue={{ min: 0, max, now: value, text: valueText }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={({ nativeEvent: { actionName } }) => {
        if (!disabled && (actionName === 'increment' || actionName === 'decrement')) {
          onCommit(clamp(value + (actionName === 'increment' ? 1 : -1)));
        }
      }}
      testID={`settings.wallpaper.${id}`} style={styles.slider}
      onLayout={event => setWidth(event.nativeEvent.layout.width)}
      onStartShouldSetResponder={() => !disabled && width > thumb}
      onResponderTerminationRequest={() => false}
      onResponderGrant={event => onPreview(atTouch(event))}
      onResponderMove={event => onPreview(atTouch(event))}
      onResponderRelease={event => { onCommit(atTouch(event)); onPreview(null); }}
      onResponderTerminate={() => onPreview(null)}>
      <View pointerEvents="none" style={[styles.track, { marginHorizontal: thumb / 2, backgroundColor: colors.borderStrong }]} />
      <View pointerEvents="none" style={[styles.thumb, { width: thumb, height: thumb, left: track * value / max,
        backgroundColor: disabled ? colors.borderStrong : colors.cta }]} />
    </View>
  </View>;
}

const styles = StyleSheet.create({
  slider: { height: 44, justifyContent: 'center' },
  track: { height: 3, borderRadius: radius.pill },
  thumb: { position: 'absolute', borderRadius: radius.pill },
  screen: { flex: 1 },
  content: { width: '100%', maxWidth: 880, alignSelf: 'center', padding: spacing.lg, paddingBottom: spacing.xxl, gap: spacing.xl },
  gallery: { flexDirection: 'row', flexWrap: 'wrap', columnGap: spacing.md, rowGap: spacing.lg },
  tile: { gap: spacing.xs },
  frame: { padding: 2, borderWidth: 2, borderRadius: radius.container },
  thumbnail: { flex: 1, width: '100%', borderRadius: radius.control },
  caption: { flex: 0, textAlign: 'center' },
  none: { alignItems: 'center', justifyContent: 'center' },
  check: { position: 'absolute', right: spacing.sm, bottom: spacing.sm, padding: spacing.xs, borderRadius: radius.pill },
  customRow: { flexDirection: 'row', alignItems: 'center', paddingRight: spacing.sm },
  customChoice: { flex: 1 },
  more: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  customPreview: { width: 44, height: 44, borderRadius: radius.control },
  motion: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: spacing.sm },
  motionLabel: { flex: 0 },
  modes: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
});
