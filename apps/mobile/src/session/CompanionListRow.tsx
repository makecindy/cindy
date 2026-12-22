import { HomeReadingRow } from './HomeReadingRow';
import { TEAMMATE_AVATAR } from '@cindy/maker-shared/teammate-status';
import type { ReactElement, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, View, type AccessibilityActionEvent, type AccessibilityActionInfo } from 'react-native';
import { Pin } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { StatusDot } from '@/components/MobilePrimitives';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, type ThemeColors } from '@/theme';
import { useReadingThemedStyles, type ReadingLayout } from '@/theme/useReadingStyles';
import { useWallpaper } from '@/theme/wallpaper';
import { useWallpaperReadingSurface } from '@/theme/useWallpaperReadingSurface';
import { useMinuteNow } from '@/utils/useMinuteNow';
import { resolveSidebarActiveFill } from './HomeActiveSelectionContext';
import { formatRemoteSessionSidebarTime } from './sessionList';
import { SessionRightSpinner } from './SessionRightSpinner';
import { SESSION_ROW_LONG_PRESS_MS } from './sessionRowGestures';

export const COMPANION_ROW_HEIGHT = 78;
export const COMPANION_ROW_AVATAR_SIZE = TEAMMATE_AVATAR.row;
export const COMPANION_ROW_DOT_SIZE = TEAMMATE_AVATAR.dot;
const LEFT_INSET = spacing.lg;

export type CompanionRowTrailing = { kind: 'time'; timestamp?: number } | { kind: 'working' };

export function CompanionListRow({
  avatar, title, titleBadge, pinned = false, device, trailing, trailingAction, preview, previewTone = 'secondary', previewPrefix, previewPrefixTestID,
  unread = false, unreadCount, mentioned = false, unreadLabel, active, disabled = false, last = false, accessibilityLabel,
  accessibilityActions, onAccessibilityAction, onPress, onLongPress, testID,
}: {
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
  unreadLabel?: string;
  active?: boolean;
  disabled?: boolean;
  last?: boolean;
  accessibilityLabel: string;
  accessibilityActions?: readonly AccessibilityActionInfo[];
  onAccessibilityAction?(event: AccessibilityActionEvent): void;
  onPress(): void;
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
  const bodyContent = (
    <>
      <View style={styles.titleRow}>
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
      <View style={styles.previewRow}>
        {typeof preview === 'string'
          ? <Text numberOfLines={1} style={[styles.preview, previewTone === 'tertiary' && styles.previewQuiet]}>
            {previewPrefix ? <Text style={styles.prefix} testID={previewPrefixTestID}>{`${previewPrefix} · `}</Text> : null}
            {preview}
          </Text>
          : <View style={styles.previewSlot}>{preview}</View>}
        {pinned ? <Pin size={iconSize.md} strokeWidth={iconStroke.thin} color={colors.textTertiary} testID="companion.row.pinned" /> : null}
        {unread ? unreadCount !== undefined
          ? <Text style={[styles.unreadCount, mentioned && styles.unreadCountMentioned]} accessibilityLabel={unreadLabel} testID="companion.row.unread">
            {`${mentioned ? '@ ' : ''}${unreadCount > 99 ? '99+' : unreadCount}`}
          </Text>
          : <View style={styles.unread} accessibilityLabel={unreadLabel} testID="companion.row.unread" /> : null}
      </View>
    </>
  );
  if (!trailingAction) {
    return <HomeReadingRow accessibilityRole="button" accessibilityLabel={spokenLabel} accessibilityState={{ disabled, ...(active === undefined ? {} : { selected: active }) }}
      accessibilityActions={accessibilityActions} onAccessibilityAction={onAccessibilityAction}
      disabled={disabled} onPress={onPress} onLongPress={onLongPress} delayLongPress={onLongPress ? SESSION_ROW_LONG_PRESS_MS : undefined}
      rowStyle={styles.row} style={({ pressed }) => [active && { backgroundColor: activeFill }, pressed && !disabled && styles.pressed]} testID={testID}>
      <View style={styles.avatar}>{avatar}</View>
      <View style={[styles.body, !last && styles.divider]}>{bodyContent}</View>
    </HomeReadingRow>;
  }
  return (
    <View style={[styles.rowWithAction, readingSurface, active && { backgroundColor: activeFill }]}>
      <Pressable accessibilityRole="button" accessibilityLabel={spokenLabel} accessibilityState={{ disabled, ...(active === undefined ? {} : { selected: active }) }}
        accessibilityActions={accessibilityActions} onAccessibilityAction={onAccessibilityAction}
        disabled={disabled} onPress={onPress} onLongPress={onLongPress} delayLongPress={onLongPress ? SESSION_ROW_LONG_PRESS_MS : undefined}
        style={({ pressed }) => [styles.rowMain, pressed && !disabled && styles.pressed]} testID={testID}>
        <View style={styles.avatar}>{avatar}</View>
        <View style={[styles.bodyWithAction, !last && styles.divider]}>{bodyContent}</View>
      </Pressable>
      <View style={[styles.trailingActionSlot, !last && styles.divider]}>
        {trailingAction}
      </View>
    </View>
  );
}

function CompanionTime({ iso }: { iso: string }) {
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

const companionRowHeight = (reading: ReadingLayout) =>
  reading.fitRow(COMPANION_ROW_HEIGHT, lineHeight.listTitle + lineHeight.subtitle, 0);

const makeStyles = (colors: ThemeColors, reading: ReadingLayout) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, height: companionRowHeight(reading), paddingLeft: LEFT_INSET },
  rowWithAction: { flexDirection: 'row', alignItems: 'stretch', height: companionRowHeight(reading) },
  rowMain: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingLeft: LEFT_INSET },
  pressed: { opacity: 0.72 },
  avatar: { width: COMPANION_ROW_AVATAR_SIZE, height: COMPANION_ROW_AVATAR_SIZE },
  body: { flex: 1, minWidth: 0, alignSelf: 'stretch', justifyContent: 'center', paddingRight: spacing.lg },
  bodyWithAction: { flex: 1, minWidth: 0, alignSelf: 'stretch', justifyContent: 'center', paddingRight: spacing.xs },
  trailingActionSlot: { alignSelf: 'stretch', justifyContent: 'center', alignItems: 'center', paddingRight: spacing.sm },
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
  preview: { flex: 1, minWidth: 0, color: colors.textSecondary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.subtitle, fontWeight: fontWeight.regular },
  previewQuiet: { color: colors.textTertiary },
  previewSlot: { flex: 1, minWidth: 0, flexDirection: 'row' },
  prefix: { color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.subtitle, fontWeight: fontWeight.medium },
  unreadCount: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.body, fontWeight: fontWeight.medium, fontVariant: ['tabular-nums'] },
  unreadCountMentioned: { color: colors.groupMentionText },
  unread: { width: COMPANION_ROW_DOT_SIZE, height: COMPANION_ROW_DOT_SIZE, borderRadius: radius.pill, backgroundColor: colors.botUnread },
  presence: { position: 'absolute', right: 0, bottom: 0, padding: 2, borderRadius: radius.pill, backgroundColor: colors.surface },
});
