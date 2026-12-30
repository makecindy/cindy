import { DimmingPressable, DimmingReadingRow, TouchShield } from './HomeReadingRow';
import { TEAMMATE_AVATAR } from '@cindy/maker-shared/teammate-status';
import type { ReactElement, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { StyleSheet, View, type AccessibilityActionEvent, type AccessibilityActionInfo } from 'react-native';
import { BellOff, Pin } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { StatusDot } from '@/components/MobilePrimitives';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, type ThemeColors } from '@/theme';
import { useReadingThemedStyles, type ReadingLayout } from '@/theme/useReadingStyles';
import { useWallpaper } from '@/theme/wallpaper';
import { useWallpaperReadingSurface } from '@/theme/useWallpaperReadingSurface';
import { useMinuteNow } from '@/utils/useMinuteNow';
import { resolveSidebarActiveFill } from './HomeActiveSelectionContext';
import { PendingOpenFill } from './PendingOpenFill';
import type { PendingOpenTarget } from './pendingOpen';
import { formatRemoteSessionSidebarTime } from './sessionList';
import { SessionRightSpinner } from './SessionRightSpinner';
import { SESSION_ROW_LONG_PRESS_MS } from './sessionRowGestures';
import { unreadCountLabel } from './teammateUnread';

export const COMPANION_ROW_HEIGHT = 78;
export const COMPANION_ROW_AVATAR_SIZE = TEAMMATE_AVATAR.row;
export const COMPANION_ROW_DOT_SIZE = TEAMMATE_AVATAR.dot;
const LEFT_INSET = spacing.lg;
const TRAILING_ACTION_TOUCH_SIZE = 44;
const TRAILING_ACTION_RESERVE = iconSize.sm + spacing.xs;
const TRAILING_ACTION_BOTTOM_INSET =
  (COMPANION_ROW_HEIGHT - lineHeight.listTitle - lineHeight.subtitle) / 2
  + (lineHeight.subtitle - iconSize.sm) / 2;

export const COMPANION_TRAILING_ACTION_STYLE = {
  width: TRAILING_ACTION_TOUCH_SIZE,
  height: TRAILING_ACTION_TOUCH_SIZE,
  alignItems: 'flex-end',
  justifyContent: 'flex-end',
  paddingRight: spacing.md,
  paddingBottom: TRAILING_ACTION_BOTTOM_INSET,
} as const;

export type CompanionRowTrailing = { kind: 'time'; timestamp?: number } | { kind: 'working' };

export function CompanionListRow({
  avatar, title, titleBadge, pinned = false, device, trailing, trailingAction, preview, previewTone = 'secondary', previewPrefix, previewPrefixTestID,
  unread = false, unreadCount, mentioned = false, mutedLabel, unreadLabel, active, selected = active, disabled = false, last = false, accessibilityLabel,
  accessibilityActions, onAccessibilityAction, onPress, onPressIn, onLongPress, testID, opens,
}: {
  opens?: PendingOpenTarget;
  avatar: ReactNode;
  title: string;
  titleBadge?: ReactNode;
  pinned?: boolean;
  device?: string;
  trailing: CompanionRowTrailing;
  trailingAction?: ReactNode;
  preview: string | ReactElement;
  previewTone?: 'secondary' | 'tertiary';
  previewPrefix?: string;
  previewPrefixTestID?: string;
  unread?: boolean;
  unreadCount?: number;
  mentioned?: boolean;
  mutedLabel?: string;
  unreadLabel?: string;
  active?: boolean;
  selected?: boolean;
  disabled?: boolean;
  last?: boolean;
  accessibilityLabel: string;
  accessibilityActions?: readonly AccessibilityActionInfo[];
  onAccessibilityAction?(event: AccessibilityActionEvent): void;
  onPress(): void;
  onPressIn?(): void;
  onLongPress?(): void;
  testID?: string;
}) {
  const { colors, mode } = useTheme();
  const styles = useReadingThemedStyles(makeStyles);
  const wallpaper = useWallpaper();
  const readingSurface = useWallpaperReadingSurface(wallpaper);
  const activeFill = active ? resolveSidebarActiveFill(colors, mode, wallpaper) : undefined;
  const { i18n } = useTranslation();
  const date = trailing.kind === 'time' && trailing.timestamp !== undefined ? new Date(trailing.timestamp) : undefined;
  const validDate = date && Number.isFinite(date.getTime()) ? date : undefined;
  const spokenLabel = validDate ? [accessibilityLabel, validDate.toLocaleString(i18n.language)].filter(Boolean).join(', ') : accessibilityLabel;
  const hasInlineSuffix = Boolean(titleBadge || device);
  const fillsTitleRow = !titleBadge || Boolean(device);
  const pendingFill = opens ? <PendingOpenFill {...opens} hidden={active} /> : null;
  const bodyContent = (
    <>
      <View style={styles.titleRow}>
        {pinned ? <Pin size={iconSize.sm} strokeWidth={iconStroke.thin} color={colors.textTertiary} testID="companion.row.pinned" /> : null}
        <Text numberOfLines={1} style={[styles.title, !hasInlineSuffix && styles.titleFill]}>{title}</Text>
        {titleBadge}
        {device ? <Text numberOfLines={1} style={[styles.device, styles.deviceFill]}>{`· ${device}`}</Text> : null}
        <View style={fillsTitleRow ? styles.trailingGap : styles.spacer} />
        <View style={styles.trailing}>
          {trailing.kind === 'working'
            ? <SessionRightSpinner testID="companion.row.working" />
            : validDate ? <CompanionTime iso={validDate.toISOString()} /> : null}
        </View>
      </View>
      <View style={[styles.previewRow, trailingAction ? styles.previewRowWithAction : null]}>
        {typeof preview === 'string'
          ? <Text numberOfLines={1} style={[styles.preview, previewTone === 'tertiary' && styles.previewQuiet]}>
            {previewPrefix ? <Text style={styles.prefix} testID={previewPrefixTestID}>{`${previewPrefix} · `}</Text> : null}
            {preview}
          </Text>
          : <View style={styles.previewSlot}>{preview}</View>}
        {mutedLabel ? <BellOff size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textTertiary} accessibilityLabel={mutedLabel} testID="companion.row.muted" /> : null}
        {unread ? unreadCount !== undefined
          ? <Text style={[styles.unreadCount, mentioned && styles.unreadCountMentioned]} accessibilityLabel={unreadLabel} testID="companion.row.unread">
            {`${mentioned ? '@ ' : ''}${unreadCountLabel(unreadCount)}`}
          </Text>
          : <View style={styles.unread} accessibilityLabel={unreadLabel} testID="companion.row.unread" /> : null}
      </View>
    </>
  );
  if (!trailingAction) {
    return <DimmingReadingRow accessibilityRole="button" accessibilityLabel={spokenLabel} accessibilityState={{ disabled, ...(selected === undefined ? {} : { selected }) }}
      accessibilityActions={accessibilityActions} onAccessibilityAction={onAccessibilityAction}
      disabled={disabled} onPress={onPress} onPressIn={onPressIn} onLongPress={onLongPress} delayLongPress={onLongPress ? SESSION_ROW_LONG_PRESS_MS : undefined}
      rowStyle={styles.row} style={active && { backgroundColor: activeFill }} testID={testID}>
      {pendingFill}
      <View style={styles.avatar}>{avatar}</View>
      <View style={[styles.body, !last && styles.divider]}>{bodyContent}</View>
    </DimmingReadingRow>;
  }
  return (
    <View style={[styles.rowWithAction, readingSurface, active && { backgroundColor: activeFill }]}>
      {pendingFill}
      <DimmingPressable accessibilityRole="button" accessibilityLabel={spokenLabel} accessibilityState={{ disabled, ...(selected === undefined ? {} : { selected }) }}
        accessibilityActions={accessibilityActions} onAccessibilityAction={onAccessibilityAction}
        disabled={disabled} onPress={onPress} onPressIn={onPressIn} onLongPress={onLongPress} delayLongPress={onLongPress ? SESSION_ROW_LONG_PRESS_MS : undefined}
        style={styles.rowMain} testID={testID}>
        <View style={styles.avatar}>{avatar}</View>
        <View style={[styles.body, !last && styles.divider]}>{bodyContent}</View>
      </DimmingPressable>
      <TouchShield style={styles.trailingActionSlot}>
        {trailingAction}
      </TouchShield>
    </View>
  );
}

export function CompanionTime({ iso }: { iso: string }) {
  const styles = useReadingThemedStyles(makeStyles);
  useMinuteNow();
  return <Text numberOfLines={1} style={styles.time}>
    {formatRemoteSessionSidebarTime(iso)}
  </Text>;
}

export function CompanionPresenceDot({ connected, testID = 'teammate.connection' }: { connected: boolean | null; testID?: string }) {
  const styles = useReadingThemedStyles(makeStyles);
  return <View testID={testID} style={styles.presence}>
    <StatusDot tone={connected === null ? 'muted' : connected ? 'ready' : 'off'} />
  </View>;
}

export const companionRowAvatarSize = (multiplier: number) =>
  multiplier < 1
    ? Math.round(COMPANION_ROW_AVATAR_SIZE * multiplier * 2) / 2
    : COMPANION_ROW_AVATAR_SIZE;

const companionRowHeight = (reading: ReadingLayout) =>
  reading.fitRow(COMPANION_ROW_HEIGHT, lineHeight.listTitle + lineHeight.subtitle, 0);

const trailingActionShift = (reading: ReadingLayout) => {
  const title = reading.scale(lineHeight.listTitle);
  const preview = reading.scale(lineHeight.subtitle);
  return (companionRowHeight(reading) - title - preview) / 2 + (preview - iconSize.sm) / 2 - TRAILING_ACTION_BOTTOM_INSET;
};

const makeStyles = (colors: ThemeColors, reading: ReadingLayout) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, height: companionRowHeight(reading), paddingLeft: LEFT_INSET },
  rowWithAction: { position: 'relative', height: companionRowHeight(reading) },
  rowMain: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingLeft: LEFT_INSET },
  avatar: {
    width: companionRowAvatarSize(reading.multiplier),
    height: companionRowAvatarSize(reading.multiplier),
  },
  body: { flex: 1, minWidth: 0, alignSelf: 'stretch', justifyContent: 'center', paddingRight: spacing.lg },
  trailingActionSlot: {
    position: 'absolute',
    right: 0,
    bottom: trailingActionShift(reading),
    width: TRAILING_ACTION_TOUCH_SIZE,
    height: TRAILING_ACTION_TOUCH_SIZE,
    alignItems: 'flex-end',
    justifyContent: 'flex-end',
  },
  divider: { borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, height: reading.scale(lineHeight.listTitle) },
  title: { flexShrink: 1, color: colors.textPrimary, fontSize: typeScale.subtitle, lineHeight: lineHeight.listTitle, fontWeight: fontWeight.medium },
  titleFill: { flex: 1, minWidth: 0 },
  device: { flexShrink: 3, color: colors.textTertiary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.listTitle, fontWeight: fontWeight.regular },
  deviceFill: { flexGrow: 1, minWidth: 0 },
  spacer: { flexGrow: 1, minWidth: spacing.sm },
  trailingGap: { width: spacing.sm },
  trailing: { minWidth: COMPANION_ROW_DOT_SIZE, alignItems: 'flex-end', justifyContent: 'center' },
  time: { color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.body, fontWeight: fontWeight.regular, fontVariant: ['tabular-nums'] },
  previewRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, height: reading.scale(lineHeight.subtitle) },
  previewRowWithAction: { paddingRight: TRAILING_ACTION_RESERVE },
  preview: { flex: 1, minWidth: 0, color: colors.textSecondary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.subtitle, fontWeight: fontWeight.regular },
  previewQuiet: { color: colors.textTertiary },
  previewSlot: { flex: 1, minWidth: 0, flexDirection: 'row' },
  prefix: { color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.subtitle, fontWeight: fontWeight.medium },
  unreadCount: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.body, fontWeight: fontWeight.medium, fontVariant: ['tabular-nums'] },
  unreadCountMentioned: { color: colors.groupMentionText },
  unread: { width: COMPANION_ROW_DOT_SIZE, height: COMPANION_ROW_DOT_SIZE, borderRadius: radius.pill, backgroundColor: colors.botUnread },
  presence: { position: 'absolute', right: 0, bottom: 0, padding: 2, borderRadius: radius.pill, backgroundColor: colors.surface },
});
