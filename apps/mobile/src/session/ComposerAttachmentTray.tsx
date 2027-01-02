import { FileTypeIcon } from '@/components/FileTypeIcon';
import { Clock, Pen, RefreshCw, X } from 'lucide-react-native';
import { Image } from 'expo-image';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, PixelRatio, Pressable, StyleSheet, View } from 'react-native';
import { Text } from '@/components/AppText';
import type { RemoteSerializedAttachment } from '@/session/types';
import type { PendingLocalAttachmentUpload } from '@/session/mobileLocalAttachmentUpload';
import { attachmentDisplayLabel, pendingUploadDisplayLabel, pendingUploadStage } from '@/session/attachments';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';

const THUMB_SIZE = 72;
const MIN_TOUCH_TARGET = 44;

export interface ComposerAttachmentTrayProps {
  attachments: readonly RemoteSerializedAttachment[];
  previews: Readonly<Record<string, string>>;
  onRemove: (attachmentId: string) => void;
  onPreview: (attachmentId: string) => void;
  pendingUploads?: readonly PendingLocalAttachmentUpload[];
  onPreviewPending: (localId: string) => void;
  onRemovePending?: (localId: string) => void;
  onRetryPending?: (localId: string) => void;
  pastePlaceholderCount?: number;
  sending?: boolean;
  removeDisabled?: boolean;
  removeDisabledReason?: string;
  testIDPrefix: string;
}

export function ComposerAttachmentTray({
  attachments,
  previews,
  onRemove,
  onPreview,
  pendingUploads = [],
  onPreviewPending,
  onRemovePending,
  onRetryPending,
  pastePlaceholderCount = 0,
  sending = false,
  removeDisabled,
  removeDisabledReason,
  testIDPrefix,
}: ComposerAttachmentTrayProps) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeTrayStyles);
  const { colors } = useTheme();
  if (attachments.length === 0 && pendingUploads.length === 0 && pastePlaceholderCount === 0) return null;
  const pendingIndicator = (color: string) => sending
    ? <Clock color={color} size={iconSize.action} strokeWidth={iconStroke.regular} />
    : <ActivityIndicator color={color} size="small" />;
  const pendingPercent = (pending: PendingLocalAttachmentUpload) => {
    const stage = pendingUploadStage(pending);
    return !sending && !pending.failed && stage.kind === 'uploading' ? stage.percent : null;
  };
  const pendingStatus = (pending: PendingLocalAttachmentUpload) => {
    const stage = pendingUploadStage(pending);
    if (stage.kind === 'uploading') return t('composer.attachments.uploadingPercent', { percent: stage.percent });
    if (stage.kind === 'preparing' && pending.hashPercent !== undefined) {
      return t('composer.attachments.verifyingPercent', { percent: pending.hashPercent });
    }
    return t(stage.kind === 'processing' ? 'composer.attachments.processing' : 'composer.attachments.preparing');
  };
  return (
    <View style={styles.tray} testID={`${testIDPrefix}.attachmentTray`}>
      {attachments.map((attachment) => {
        const preview = attachment.category === 'image' ? previews[attachment.id] : undefined;
        if (preview) {
          return (
            <View key={attachment.id} style={styles.thumbCard} testID={`${testIDPrefix}.attachmentThumb`}>
              <Pressable
                accessibilityLabel={t('composer.attachments.viewImage', { name: attachment.name })}
                accessibilityRole="button"
                onPress={() => onPreview(attachment.id)}
                style={({ pressed }) => [styles.thumbPressable, pressed && styles.pressed]}
                testID={`${testIDPrefix}.attachmentThumbPreview`}
              >
                <Image contentFit="cover" source={{ uri: preview }} style={styles.thumbImage} transition={0} />
                {attachment.annotated ? (
                  <View style={styles.thumbAnnotatedBadge} testID={`${testIDPrefix}.attachmentAnnotatedBadge`}>
                    <Pen color={colors.swipeActionText} size={10} strokeWidth={2.5} />
                  </View>
                ) : null}
              </Pressable>
              <Pressable
                accessibilityHint={removeDisabledReason}
                accessibilityLabel={t('composer.attachments.removeAttachment', { name: attachment.name })}
                accessibilityRole="button"
                disabled={removeDisabled}
                hitSlop={6}
                onPress={() => onRemove(attachment.id)}
                style={({ pressed }) => [styles.thumbRemove, pressed && styles.pressed]}
                testID={`${testIDPrefix}.attachmentRemoveButton`}
              >
                <X color={colors.textPrimary} size={iconSize.xs} strokeWidth={iconStroke.bold} />
              </Pressable>
            </View>
          );
        }
        return (
          <View key={attachment.id} style={styles.chip} testID={`${testIDPrefix}.attachmentChip`}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={attachmentDisplayLabel(attachment)}
              onPress={() => onPreview(attachment.id)}
              style={styles.chipPreview}
            >
              <FileTypeIcon name={attachment.name} mimeType={attachment.mimeType} />
              <Text numberOfLines={1} style={styles.chipText}>
                {attachmentDisplayLabel(attachment)}
              </Text>
            </Pressable>
            <Pressable
              accessibilityHint={removeDisabledReason}
              accessibilityLabel={t('composer.attachments.removeAttachment', { name: attachment.name })}
              accessibilityRole="button"
              disabled={removeDisabled}
              onPress={() => onRemove(attachment.id)}
              style={({ pressed }) => [styles.chipRemove, pressed && styles.pressed]}
              testID={`${testIDPrefix}.attachmentRemoveButton`}
            >
              <X color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
            </Pressable>
          </View>
        );
      })}
      {pendingUploads.map((pending) =>
        pending.kind === 'image' ? (
        <View key={pending.localId} style={styles.thumbCard} testID={`${testIDPrefix}.attachmentPendingThumb`}>
          <View style={styles.thumbPressable}>
            {pending.previewUri ? (
              <Image contentFit="cover" source={{ uri: pending.previewUri }} style={styles.thumbImage} transition={0} />
            ) : null}
            {pending.failed ? (
              <Pressable
                accessibilityLabel={t('composer.attachments.retryUpload', { name: pending.name })}
                accessibilityRole="button"
                onPress={() => onRetryPending?.(pending.localId)}
                style={({ pressed }) => [styles.thumbBusyOverlay, pressed && styles.pressed]}
                testID={`${testIDPrefix}.attachmentPendingRetryButton`}
              >
                <RefreshCw color={colors.swipeActionText} size={iconSize.md} strokeWidth={iconStroke.bold} />
                <Text style={styles.thumbFailedText}>{t('composer.attachments.retry')}</Text>
              </Pressable>
            ) : (
              <Pressable
                accessibilityLabel={t('composer.attachments.viewImage', { name: pending.name })}
                accessibilityRole="button"
                disabled={!pending.previewUri}
                onPress={() => onPreviewPending(pending.localId)}
                style={({ pressed }) => [styles.thumbBusyOverlay, pressed && styles.pressed]}
                testID={`${testIDPrefix}.attachmentPendingPreviewButton`}
              >
                {pendingIndicator(colors.swipeActionText)}
                {pendingPercent(pending) === null ? null : (
                  <Text style={styles.thumbFailedText} testID={`${testIDPrefix}.attachmentPendingThumbProgress`}>
                    {t('composer.attachments.uploadPercent', { percent: pendingPercent(pending) })}
                  </Text>
                )}
              </Pressable>
            )}
          </View>
          <Pressable
            accessibilityHint={removeDisabledReason}
            accessibilityLabel={pending.failed ? t('composer.attachments.removeFailed', { name: pending.name }) : t('composer.attachments.cancelUpload', { name: pending.name })}
            accessibilityRole="button"
            disabled={removeDisabled}
            hitSlop={6}
            onPress={() => onRemovePending?.(pending.localId)}
            style={({ pressed }) => [styles.thumbRemove, pressed && styles.pressed]}
            testID={`${testIDPrefix}.attachmentPendingRemoveButton`}
          >
            <X color={colors.textPrimary} size={iconSize.xs} strokeWidth={iconStroke.bold} />
          </Pressable>
        </View>
      ) : (
        <View key={pending.localId} style={styles.chip} testID={`${testIDPrefix}.attachmentPendingChip`}>
          {pending.failed ? (
            <Pressable
              accessibilityLabel={t('composer.attachments.retryUpload', { name: pending.name })}
              accessibilityRole="button"
              hitSlop={8}
              onPress={() => onRetryPending?.(pending.localId)}
              style={({ pressed }) => pressed && styles.pressed}
              testID={`${testIDPrefix}.attachmentPendingRetryButton`}
            >
              <RefreshCw color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.bold} />
            </Pressable>
          ) : (
            pendingIndicator(colors.textSecondary)
          )}
          <FileTypeIcon name={pending.name} />
          {sending || pending.failed ? (
            <Text numberOfLines={1} style={styles.chipText}>
              {pending.failed ? t('composer.attachments.uploadFailed', { name: pending.name }) : pendingUploadDisplayLabel(pending)}
            </Text>
          ) : (
            <View style={styles.chipLabelStack}>
              <Text numberOfLines={1} style={styles.chipText}>
                {pendingUploadDisplayLabel(pending)}
              </Text>
              <Text numberOfLines={pending.hashPercent === undefined ? 1 : 2} style={styles.chipStatus} testID={`${testIDPrefix}.attachmentPendingStatus`}>
                {pendingStatus(pending)}
              </Text>
              {pending.stalled ? (
                <Text accessibilityLiveRegion="polite" style={styles.chipStatus}>
                  {onRemovePending && !removeDisabled
                    ? t('composer.attachments.stalledCancelable')
                    : t('composer.attachments.stalled')}
                </Text>
              ) : null}
            </View>
          )}
          <Pressable
            accessibilityHint={removeDisabledReason}
            accessibilityLabel={pending.failed ? t('composer.attachments.removeFailed', { name: pending.name }) : t('composer.attachments.cancelUpload', { name: pending.name })}
            accessibilityRole="button"
            disabled={removeDisabled}
            onPress={() => onRemovePending?.(pending.localId)}
            style={({ pressed }) => [styles.chipRemove, pressed && styles.pressed]}
            testID={`${testIDPrefix}.attachmentPendingRemoveButton`}
          >
            <X color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          </Pressable>
        </View>
        ))}
      {Array.from({ length: pastePlaceholderCount }, (_, index) => (
        <View
          key={`paste-placeholder-${index}`}
          style={styles.thumbCard}
          testID={`${testIDPrefix}.attachmentPastePlaceholder`}
        >
          <View style={[styles.thumbPressable, styles.pastePlaceholderBody]}>
            {pendingIndicator(colors.textSecondary)}
          </View>
        </View>
      ))}
    </View>
  );
}

export interface ComposerAttachmentCollapsedBadgeProps {
  attachments: readonly RemoteSerializedAttachment[];
  previews: Readonly<Record<string, string>>;
  pendingUploads?: readonly PendingLocalAttachmentUpload[];
  pastePlaceholderCount?: number;
  onPress: () => void;
  testID?: string;
}

const COLLAPSED_BADGE_SIZE = 30;
const COLLAPSED_BADGE_TOUCH_INSET = (MIN_TOUCH_TARGET - COLLAPSED_BADGE_SIZE) / 2;

export function ComposerAttachmentCollapsedBadge({
  attachments,
  previews,
  pendingUploads = [],
  pastePlaceholderCount = 0,
  onPress,
  testID,
}: ComposerAttachmentCollapsedBadgeProps) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeTrayStyles);
  const count = attachments.length + pendingUploads.length + pastePlaceholderCount;
  if (count === 0) return null;
  let firstPreview: string | undefined;
  for (const attachment of attachments) {
    if (attachment.category === 'image' && previews[attachment.id]) {
      firstPreview = previews[attachment.id];
      break;
    }
  }
  if (!firstPreview) {
    firstPreview = pendingUploads.find((pending) => pending.kind === 'image')?.previewUri;
  }
  const extra = count - 1;
  return (
    <Pressable
      accessibilityLabel={t('composer.attachments.collapsedBadge', { count })}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [styles.collapsedBadge, pressed && styles.pressed]}
      testID={testID}
    >
      <View style={styles.collapsedBadgeThumb}>
        {firstPreview ? (
          <Image contentFit="cover" source={{ uri: firstPreview }} style={styles.collapsedBadgeImage} transition={0} />
        ) : (
          <View style={styles.collapsedBadgeFallback}>
            <Text style={styles.collapsedBadgeFallbackText}>{count}</Text>
          </View>
        )}
        {firstPreview && extra > 0 ? (
          <View style={styles.collapsedBadgeOverlay}>
            <Text style={styles.collapsedBadgeOverlayText}>{`+${extra}`}</Text>
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}

function makeTrayStyles(colors: ThemeColors) {
  return {
    tray: {
      alignItems: 'flex-start' as const,
      flexDirection: 'row' as const,
      flexWrap: 'wrap' as const,
      gap: spacing.sm,
      paddingBottom: spacing.sm,
    },
    thumbCard: {
      height: THUMB_SIZE,
      width: THUMB_SIZE,
    },
    thumbPressable: {
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      height: '100%' as const,
      overflow: 'hidden' as const,
      width: '100%' as const,
    },
    thumbImage: {
      height: '100%' as const,
      width: '100%' as const,
    },
    pastePlaceholderBody: {
      alignItems: 'center' as const,
      backgroundColor: colors.surfaceChip,
      justifyContent: 'center' as const,
    },
    thumbBusyOverlay: {
      alignItems: 'center' as const,
      backgroundColor: colors.overlay,
      bottom: 0,
      gap: 2,
      justifyContent: 'center' as const,
      left: 0,
      position: 'absolute' as const,
      right: 0,
      top: 0,
    },
    thumbFailedText: {
      color: colors.swipeActionText,
      fontSize: typeScale.micro,
      lineHeight: lineHeight.micro,
      fontWeight: fontWeight.semibold,
    },
    thumbAnnotatedBadge: {
      alignItems: 'center' as const,
      backgroundColor: colors.statusError,
      borderRadius: radius.pill,
      bottom: 4,
      height: 18,
      justifyContent: 'center' as const,
      left: 4,
      position: 'absolute' as const,
      width: 18,
    },
    thumbRemove: {
      alignItems: 'center' as const,
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      height: 22,
      justifyContent: 'center' as const,
      position: 'absolute' as const,
      right: 4,
      top: 4,
      width: 22,
    },
    chip: {
      alignItems: 'center' as const,
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      flexDirection: 'row' as const,
      gap: spacing.sm,
      maxWidth: '100%' as const,
      paddingLeft: spacing.lg,
      paddingRight: spacing.md,
      minHeight: PixelRatio.roundToNearestPixel(44),
    },
    chipPreview: {
      alignItems: 'center' as const,
      alignSelf: 'stretch' as const,
      flexDirection: 'row' as const,
      flexShrink: 1,
      gap: spacing.sm,
      minWidth: 0,
    },
    chipText: {
      color: colors.textPrimary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      maxWidth: 220,
    },
    chipLabelStack: {
      flexShrink: 1,
    },
    chipStatus: {
      color: colors.textSecondary,
      flexShrink: 0,
      fontSize: typeScale.caption,
      fontVariant: ['tabular-nums' as const],
      lineHeight: lineHeight.caption,
    },
    chipRemove: {
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      flexShrink: 0,
      justifyContent: 'flex-end' as const,
      marginLeft: -(MIN_TOUCH_TARGET - spacing.md - iconSize.sm),
      marginRight: -spacing.md,
      minHeight: MIN_TOUCH_TARGET,
      minWidth: MIN_TOUCH_TARGET,
      paddingRight: spacing.md,
    },
    pressed: {
      opacity: 0.7,
    },
    collapsedBadge: {
      alignItems: 'center' as const,
      height: MIN_TOUCH_TARGET,
      justifyContent: 'center' as const,
      marginLeft: -COLLAPSED_BADGE_TOUCH_INSET,
      marginRight: spacing.sm - COLLAPSED_BADGE_TOUCH_INSET,
      width: MIN_TOUCH_TARGET,
    },
    collapsedBadgeThumb: {
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      height: COLLAPSED_BADGE_SIZE,
      overflow: 'hidden' as const,
      width: COLLAPSED_BADGE_SIZE,
    },
    collapsedBadgeImage: {
      height: '100%' as const,
      width: '100%' as const,
    },
    collapsedBadgeFallback: {
      alignItems: 'center' as const,
      backgroundColor: colors.surfaceChip,
      height: '100%' as const,
      justifyContent: 'center' as const,
      width: '100%' as const,
    },
    collapsedBadgeFallbackText: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.semibold,
    },
    collapsedBadgeOverlay: {
      alignItems: 'center' as const,
      backgroundColor: colors.overlay,
      bottom: 0,
      justifyContent: 'center' as const,
      left: 0,
      position: 'absolute' as const,
      right: 0,
      top: 0,
    },
    collapsedBadgeOverlayText: {
      color: colors.swipeActionText,
      fontSize: typeScale.micro,
      lineHeight: lineHeight.micro,
      fontWeight: fontWeight.semibold,
    },
  };
}
