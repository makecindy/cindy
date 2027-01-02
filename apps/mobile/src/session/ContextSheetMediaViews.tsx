import { useEffect } from 'react';
import { Check } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Image } from 'expo-image';
import {
  ActivityIndicator,
  Pressable,
  Platform,
  ScrollView,
  View,
} from 'react-native';
import { Text } from '@/components/AppText';
import { useContextSheetDismissAction } from '@/session/ContextSheet';
import type { ContextSheetMediaSelection } from '@/session/ContextSheetMediaSelection';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import {
  isContextSheetMediaAssetAvailable,
  useContextSheetMediaAssets,
  type ContextSheetMediaAsset,
} from '@/session/useContextSheetMediaAssets';

const STRIP_THUMB_SIZE = 96;
const NO_VISIBLE_ASSETS: readonly ContextSheetMediaAsset[] = [];
const SELECT_HIT_SIZE = 44;
const GRID_COLUMNS = 3;

export interface ContextSheetMediaCallbacks {
  onToggleAsset: (asset: ContextSheetMediaAsset, dismiss?: (afterClose: () => void) => void) => void;
  selectedAssetIds: ReadonlySet<string>;
  busyAssetIds?: ReadonlySet<string>;
  disabled?: boolean;
  selection?: ContextSheetMediaSelection;
}

export function RecentPhotosStrip({
  enabled,
  onToggleAsset,
  selectedAssetIds,
  busyAssetIds,
  disabled,
  selection,
  testID,
}: ContextSheetMediaCallbacks & { enabled: boolean; testID?: string }) {
  const dismiss = useContextSheetDismissAction();
  const selecting = !!selection && selection.assets.length > 0;
  const styles = useThemedStyles(makeMediaStyles);
  const media = useContextSheetMediaAssets({ enabled, kind: 'recent' });
  const retainVisible = selection?.retainVisible;

  useEffect(() => {
    if (media.status === 'idle' || media.status === 'loading') return;
    if (media.status === 'ready') retainVisible?.(media.assets, isContextSheetMediaAssetAvailable);
    else retainVisible?.(NO_VISIBLE_ASSETS);
  }, [media.assets, media.status, retainVisible]);

  if (media.status === 'unavailable') return null;
  if (media.status === 'denied') {
    return (
      <PermissionHint
        onRequest={media.requestPermission}
        testID={testID ? `${testID}.permission` : undefined}
      />
    );
  }
  if (media.status !== 'ready' || media.assets.length === 0) {
    return null;
  }
  return (
    <ScrollView
      contentContainerStyle={styles.stripContent}
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.strip}
      testID={testID}
    >
      {media.assets.map((asset) => (
        <MediaThumb
          asset={asset}
          busy={busyAssetIds?.has(asset.id) ?? false}
          disabled={disabled || selectedAssetIds.has(asset.id) || busyAssetIds?.has(asset.id)}
          key={asset.id}
          onPress={() => (selecting ? selection.toggle(asset) : onToggleAsset(asset, dismiss))}
          onToggleSelect={selection ? () => selection.toggle(asset) : undefined}
          pendingIndex={selection?.order.get(asset.id)}
          selected={selectedAssetIds.has(asset.id)}
          size={STRIP_THUMB_SIZE}
        />
      ))}
    </ScrollView>
  );
}

export function ScreenshotsGrid({
  enabled,
  onToggleAsset,
  selectedAssetIds,
  busyAssetIds,
  disabled,
  contentWidth,
  testID,
}: ContextSheetMediaCallbacks & { enabled: boolean; contentWidth: number; testID?: string }) {
  const styles = useThemedStyles(makeMediaStyles);
  const { t } = useTranslation();
  const media = useContextSheetMediaAssets({ enabled, kind: 'screenshots' });
  const thumbSize = Math.floor((contentWidth - spacing.sm * (GRID_COLUMNS - 1)) / GRID_COLUMNS);

  if (media.status === 'denied') {
    return (
      <PermissionHint
        onRequest={media.requestPermission}
        testID={testID ? `${testID}.permission` : undefined}
      />
    );
  }
  if (media.status === 'unavailable' || (media.status === 'ready' && media.assets.length === 0)) {
    return <Text style={styles.emptyText}>{t('interaction.contextSheet.noScreenshots')}</Text>;
  }
  const rows: ContextSheetMediaAsset[][] = [];
  for (let i = 0; i < media.assets.length; i += GRID_COLUMNS) {
    rows.push(media.assets.slice(i, i + GRID_COLUMNS));
  }
  return (
    <View style={styles.grid} testID={testID}>
      {rows.map((row) => (
        <View key={row[0]?.id} style={styles.gridRow}>
          {row.map((asset) => (
            <MediaThumb
              asset={asset}
              busy={busyAssetIds?.has(asset.id) ?? false}
              disabled={disabled || selectedAssetIds.has(asset.id) || busyAssetIds?.has(asset.id)}
              key={asset.id}
              onPress={() => onToggleAsset(asset)}
                  selected={selectedAssetIds.has(asset.id)}
              size={thumbSize}
            />
          ))}
        </View>
      ))}
    </View>
  );
}

function MediaThumb({
  asset,
  busy,
  disabled,
  onPress,
  onToggleSelect,
  pendingIndex,
  selected,
  size,
}: {
  asset: ContextSheetMediaAsset;
  busy: boolean;
  disabled?: boolean;
  onPress: () => void;
  onToggleSelect?: () => void;
  pendingIndex?: number;
  selected: boolean;
  size: number;
}) {
  const styles = useThemedStyles(makeMediaStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const accessibilityLabel = t('interaction.contextSheet.mediaSelect', { name: asset.filename });
  const inactive = !!disabled || busy;
  const picked = pendingIndex !== undefined;
  return (
    <View style={[styles.thumb, { height: size, width: size }]}>
      <Pressable
        accessibilityLabel={accessibilityLabel}
        accessibilityRole="button"
        accessibilityState={{ disabled: inactive, selected: selected || picked }}
        disabled={inactive}
        onPress={onPress}
        style={({ pressed }) => [styles.thumbImage, pressed && styles.thumbPressed]}
        testID={`contextSheet.mediaThumb.${asset.id}`}
      >
        <Image contentFit="cover" recyclingKey={asset.id} source={{ uri: asset.uri }} style={styles.thumbImage} transition={0} />
      </Pressable>
      {selected ? (
        <View pointerEvents="none" style={styles.thumbBadge}>
          <Check color={colors.ctaText} size={iconSize.xs} strokeWidth={iconStroke.bold} />
        </View>
      ) : null}
      {busy ? (
        <View pointerEvents="none" style={styles.thumbBusyOverlay}>
          <ActivityIndicator color={colors.swipeActionText} size="small" />
        </View>
      ) : null}
      {onToggleSelect && !selected && !busy ? (
        <Pressable
          accessibilityLabel={accessibilityLabel}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: picked, disabled: !!disabled }}
          disabled={disabled}
          onPress={onToggleSelect}
          style={({ pressed }) => [styles.thumbSelectHit, pressed && styles.thumbPressed]}
          testID={`contextSheet.mediaSelect.${asset.id}`}
        >
          {picked ? (
            <View style={styles.thumbBadge}>
              <Text style={styles.thumbBadgeText}>{pendingIndex}</Text>
            </View>
          ) : (
            <View style={styles.thumbSelectRing} />
          )}
        </Pressable>
      ) : null}
    </View>
  );
}

function PermissionHint({ onRequest, testID }: { onRequest: () => void; testID?: string }) {
  const styles = useThemedStyles(makeMediaStyles);
  const { t } = useTranslation();
  return (
    <View style={styles.permissionHint} testID={testID}>
      <Text style={styles.permissionText}>{t('interaction.contextSheet.photoPermissionHint')}</Text>
      <Pressable
        accessibilityLabel={t('interaction.contextSheet.enablePhotoPermission')}
        accessibilityRole="button"
        onPress={onRequest}
        style={({ pressed }) => [styles.permissionButton, pressed && styles.thumbPressed]}
      >
        <Text style={styles.permissionButtonText}>{t('interaction.contextSheet.enable')}</Text>
      </Pressable>
    </View>
  );
}

function makeMediaStyles(colors: ThemeColors) {
  return {
    strip: {
      marginTop: Platform.OS === 'ios' ? 0 : spacing.md,
    },
    stripContent: {
      gap: spacing.sm,
    },
    grid: {
      gap: spacing.sm,
      paddingTop: spacing.lg,
    },
    gridRow: {
      flexDirection: 'row' as const,
      gap: spacing.sm,
    },
    thumb: {
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.container,
      overflow: 'hidden' as const,
    },
    thumbPressed: {
      opacity: 0.7,
    },
    thumbImage: {
      height: '100%' as const,
      width: '100%' as const,
    },
    thumbBadge: {
      alignItems: 'center' as const,
      backgroundColor: colors.cta,
      borderRadius: radius.pill,
      height: 22,
      justifyContent: 'center' as const,
      position: 'absolute' as const,
      right: 6,
      top: 6,
      width: 22,
    },
    thumbSelectHit: {
      height: SELECT_HIT_SIZE,
      position: 'absolute' as const,
      right: 0,
      top: 0,
      width: SELECT_HIT_SIZE,
    },
    thumbSelectRing: {
      backgroundColor: colors.overlay,
      borderColor: colors.swipeActionText,
      borderRadius: radius.pill,
      borderWidth: 1.5,
      height: 22,
      position: 'absolute' as const,
      right: 6,
      top: 6,
      width: 22,
    },
    thumbBadgeText: {
      color: colors.ctaText,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.semibold,
      textAlign: 'center' as const,
    },
    thumbBusyOverlay: {
      alignItems: 'center' as const,
      backgroundColor: colors.overlay,
      bottom: 0,
      justifyContent: 'center' as const,
      left: 0,
      position: 'absolute' as const,
      right: 0,
      top: 0,
    },
    emptyText: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      paddingTop: spacing.xl,
      textAlign: 'center' as const,
    },
    permissionHint: {
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      gap: spacing.md,
      justifyContent: 'space-between' as const,
      paddingTop: spacing.md,
    },
    permissionText: {
      color: colors.textTertiary,
      flex: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    permissionButton: {
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      paddingHorizontal: spacing.lg,
      paddingVertical: 6,
    },
    permissionButtonText: {
      color: colors.textPrimary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
  };
}
