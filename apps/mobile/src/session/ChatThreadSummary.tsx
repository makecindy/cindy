import type { ReactNode } from 'react';
import { Pressable, StyleSheet, View, type StyleProp, type TextStyle } from 'react-native';
import { useTranslation } from 'react-i18next';
import { formatBotMessageGroupTime } from '@cindy/maker-shared/botTimeline';
import { Text } from '@/components/AppText';
import { fontWeight, lineHeight, radius, spacing, typeScale, useThemedStyles, type ThemeColors } from '@/theme';
import { useMinuteNow } from '@/utils/useMinuteNow';

export function ChatThreadSummary({ avatars, replyCount, lastReplyAt, unreadDot = false, leadingIcon, leadingLabel, leadingTestID, topicExcerpt, pill = false, trailing, onPress, onLongPress, testID, accessibilityHint, compact = false, showEmpty = false }: {
  avatars: ReactNode[];
  replyCount: number;
  lastReplyAt?: number | null;
  unreadDot?: boolean;
  leadingIcon?: ReactNode;
  leadingLabel?: string;
  leadingTestID?: string;
  topicExcerpt?: string;
  pill?: boolean;
  trailing?: ReactNode;
  onPress(): void;
  onLongPress?: () => void;
  testID: string;
  accessibilityHint?: string;
  compact?: boolean;
  showEmpty?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  if (!replyCount && !showEmpty) return null;
  const hitSlop = pill ? spacing.sm : compact ? 6 : undefined;
  return <Pressable accessibilityRole="button" accessibilityHint={accessibilityHint} delayLongPress={260} hitSlop={hitSlop} onPress={onPress} onLongPress={onLongPress}
    style={({ pressed }) => [styles.entry, compact && styles.compactEntry, pill && styles.pillEntry, pressed && styles.pressed]} testID={testID}>
    {leadingIcon}
    {leadingLabel ? <Text numberOfLines={1} style={styles.leadingLabel} testID={leadingTestID}>{leadingLabel}</Text> : null}
    {topicExcerpt ? (
      <Text numberOfLines={1} ellipsizeMode="tail" style={styles.topicExcerpt}>{topicExcerpt}</Text>
    ) : (
      <>
        {avatars.length ? <View style={styles.avatars}>{avatars.slice(0, 3).map((avatar, index) =>
          <View key={index} style={[styles.avatar, index ? styles.overlap : undefined, { zIndex: avatars.length - index }]}>{avatar}</View>)}</View> : null}
        <Text numberOfLines={1} style={[styles.count, compact && styles.compactCount]}>{replyCount
          ? t('groupChat.thread.replyCount', { count: replyCount }) : t('groupChat.thread.title')}</Text>
      </>
    )}
    {unreadDot ? <View style={styles.unreadDot} testID={`${testID}.unread`} /> : null}
    {!lastReplyAt ? null : compact
      ? <Text numberOfLines={1} style={[styles.time, styles.detail]}>{formatBotMessageGroupTime(lastReplyAt, i18n.language)}</Text>
      : <ThreadReplyAge lastReplyAt={lastReplyAt} style={[styles.time, styles.detail]} />}
    {trailing}
  </Pressable>;
}

function ThreadReplyAge({ lastReplyAt, style }: { lastReplyAt: number; style: StyleProp<TextStyle> }) {
  const { t } = useTranslation();
  useMinuteNow();
  const minutes = Math.max(0, Math.floor((Date.now() - lastReplyAt) / 60000));
  return <Text numberOfLines={1} style={style}>
    {t(minutes < 60 ? 'groupChat.thread.lastMinutes' : 'groupChat.thread.lastHours', { count: minutes < 60 ? minutes : Math.floor(minutes / 60) })}
  </Text>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  entry: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: spacing.sm, maxWidth: '100%', paddingTop: spacing.xs, paddingBottom: spacing.md },
  compactEntry: { minHeight: 32, paddingTop: spacing.xs, paddingBottom: 0, gap: spacing.xs + 2 },
  pillEntry: {
    minHeight: 28,
    alignSelf: 'flex-start',
    maxWidth: '100%',
    paddingTop: 0,
    paddingBottom: 0,
    paddingHorizontal: spacing.sm + 2,
    borderRadius: radius.control,
    backgroundColor: colors.chatCodeSurface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.borderTranslucent,
    gap: spacing.xs + 1,
  },
  leadingLabel: { fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, color: colors.textTertiary, flexShrink: 0 },
  topicExcerpt: { fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium, color: colors.groupMentionText, flexShrink: 1, minWidth: 0 },
  pressed: { opacity: 0.72 },
  avatars: { flexDirection: 'row', alignItems: 'center', paddingLeft: 1 },
  avatar: { borderRadius: radius.pill, borderWidth: 2, borderColor: colors.surface, overflow: 'hidden' },
  overlap: { marginLeft: -spacing.xs },
  count: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular, color: colors.textPrimary, flexShrink: 0 },
  compactCount: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  unreadDot: { width: 6, height: 6, borderRadius: radius.pill, backgroundColor: colors.botUnread },
  time: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular, color: colors.textTertiary },
  detail: { flexShrink: 1, minWidth: 0 },
});
