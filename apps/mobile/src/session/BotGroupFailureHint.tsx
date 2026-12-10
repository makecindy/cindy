import type { ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { AtSign, ChevronDown, ChevronRight, CircleAlert, MessagesSquare, X } from 'lucide-react-native';
import {
  isBotGroupRuntimeFailureCode,
  readBotGroupRuntimeFailureReason,
  type BotGroupExecutionFailureView,
  type BotGroupFailureAlert,
  type BotGroupMemberView,
  type BotGroupThreadSummary,
} from '@cindy/maker-shared/botGroupChat';
import { formatBotGroupThreadRootTitle } from '@cindy/maker-shared/botGroupPresentation';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';
import { BotGroupRuntimeFailureNotice } from './BotGroupRuntimeFailureNotice';
import { CompanionSheet } from './CompanionSheet';

type AttentionKind = 'failure' | 'mention' | 'thread';

interface AttentionSegment {
  kind: AttentionKind;
  count: number;
  label: string;
  icon: ReactNode;
}

function describeMobileFailureSummary(
  t: (key: string, options?: Record<string, unknown>) => string,
  code: unknown,
  reason: unknown,
  name: string,
): string {
  if (!isBotGroupRuntimeFailureCode(code)) {
    return name ? t('groupChat.failureHint.one', { name }) : t('groupChat.failureHint.oneAnonymous');
  }
  const publicReason = readBotGroupRuntimeFailureReason(code, reason);
  const key = publicReason
    ? `groupChat.notice.runtimeFailureReason.${publicReason}.summary`
    : `groupChat.notice.runtimeFailure.${code}.summary`;
  return t(key, { name });
}

export function BotGroupInlineFailureNote({
  failures,
  onPress,
}: {
  failures: readonly BotGroupExecutionFailureView[];
  onPress: (items: readonly BotGroupExecutionFailureView[]) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const valid = failures.filter(item => isBotGroupRuntimeFailureCode(item.code));
  if (!valid.length) return null;

  const single = valid.length === 1 ? valid[0]! : null;
  const label = single
    ? describeMobileFailureSummary(t, single.code, single.reason, single.botName)
    : t('groupChat.failureHint.inlineMany', {
        names: [...new Set(valid.map(item => item.botName).filter(Boolean))].slice(0, 2).join(t('groupChat.memberSeparator')),
        count: valid.length,
      });

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      onPress={() => onPress(valid)}
      style={({ pressed }) => [styles.inlineButton, pressed && styles.pressed]}
      testID="botGroup.inlineFailure"
    >
      <View style={styles.dot} />
      <Text numberOfLines={1} ellipsizeMode="tail" style={styles.inlineLabel}>
        {label}
      </Text>
      <ChevronDown size={iconSize.xs} strokeWidth={iconStroke.regular} color={colors.textTertiary} />
    </Pressable>
  );
}

export function BotGroupInlineFailureSheet({
  visible,
  failures,
  members,
  onClose,
}: {
  visible: boolean;
  members: readonly BotGroupMemberView[];
  failures: readonly BotGroupExecutionFailureView[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  return (
    <CompanionSheet
      visible={visible && failures.length > 0}
      title={t('groupChat.failureHint.title')}
      onClose={onClose}
      testID="botGroup.inlineFailureSheet"
    >
      <ScrollView
        style={styles.sheetScroll}
        contentContainerStyle={styles.sheetContent}
        showsVerticalScrollIndicator={false}
      >
        {failures.map((entry) => (
          isBotGroupRuntimeFailureCode(entry.code) ? (
            <BotGroupRuntimeFailureNotice
              key={`${entry.executionId}:${entry.epoch}`}
              member={members.find(candidate => candidate.botId === entry.botId)}
              code={entry.code}
              name={entry.botName}
              reason={entry.reason}
              diagnostic={entry.localDiagnostic}
            />
          ) : null
        ))}
      </ScrollView>
    </CompanionSheet>
  );
}

export function BotGroupAttentionCapsule({
  failureCount,
  mentionCount,
  threadCount,
  onPress,
  onDismiss,
}: {
  failureCount: number;
  mentionCount: number;
  threadCount: number;
  onPress: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);

  const segments: AttentionSegment[] = [];
  if (failureCount > 0) {
    segments.push({
      kind: 'failure',
      count: failureCount,
      label: t('groupChat.failureHint.title'),
      icon: <CircleAlert size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.statusError} />,
    });
  }
  if (mentionCount > 0) {
    segments.push({
      kind: 'mention',
      count: mentionCount,
      label: t('groupChat.mask.catchup.me'),
      icon: <AtSign size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.botUnread} />,
    });
  }
  if (threadCount > 0) {
    segments.push({
      kind: 'thread',
      count: threadCount,
      label: t('groupChat.thread.indexTitle'),
      icon: <MessagesSquare size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textSecondary} />,
    });
  }
  if (!segments.length) return null;

  const accessibilityLabel = segments
    .map(segment => (segment.count > 0 ? `${segment.label} ${segment.count}` : segment.label))
    .join(' · ');

  return (
    <View style={styles.pill} testID="botGroup.attentionHint">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        hitSlop={4}
        onPress={onPress}
        style={({ pressed }) => [styles.pillMain, pressed && styles.pressed]}
        testID="botGroup.attentionHint.action"
      >
        {segments.length === 1 ? (
          <View style={styles.singleSegment} testID={`botGroup.attentionHint.segment.${segments[0]!.kind}`}>
            {segments[0]!.icon}
            <Text numberOfLines={1} style={styles.pillLabel}>
              {segments[0]!.label}
            </Text>
            {segments[0]!.count > 0 ? (
              <Text style={styles.pillCountMuted}>{segments[0]!.count}</Text>
            ) : null}
          </View>
        ) : (
          <View style={styles.multiSegments}>
            {segments.map(segment => (
              <View key={segment.kind} style={styles.multiSegmentItem} testID={`botGroup.attentionHint.segment.${segment.kind}`}>
                {segment.icon}
                {segment.count > 0 ? (
                  <Text style={styles.pillCountPrimary}>{segment.count}</Text>
                ) : null}
              </View>
            ))}
          </View>
        )}
      </Pressable>
      <View style={styles.pillDivider} />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('groupChat.thread.dismiss')}
        hitSlop={6}
        onPress={onDismiss}
        style={({ pressed }) => [styles.pillDismiss, pressed && styles.pressed]}
        testID="botGroup.attentionHint.dismiss"
      >
        <X size={iconSize.xs} strokeWidth={iconStroke.regular} color={colors.textTertiary} />
      </Pressable>
    </View>
  );
}

export function GroupAttentionSection({
  icon,
  title,
  count,
  testID,
  children,
}: {
  icon: ReactNode;
  title: string;
  count: number;
  testID?: string;
  children: ReactNode;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.section} testID={testID}>
      <View style={styles.sectionHeader}>
        {icon}
        <Text numberOfLines={1} style={styles.sectionTitle}>{title}</Text>
        {count > 0 ? <Text style={styles.sectionCount}>{count}</Text> : null}
      </View>
      <View style={styles.sectionBody}>{children}</View>
    </View>
  );
}

export function GroupFailureRows({
  failures,
  onSelect,
}: {
  failures: readonly BotGroupFailureAlert[];
  onSelect: (alert: BotGroupFailureAlert) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <>
      {failures.map((alert) => {
        const name = alert.botName.trim() || t('groupChat.failureHint.title');
        const scopeLabel = alert.threadRootId !== undefined
          ? t(`groupChat.mask.catchup.${alert.threadRootId ? 'thread' : 'main'}`)
          : '';
        const summary = describeMobileFailureSummary(t, alert.code, alert.reason, alert.botName);
        return (
          <Pressable
            key={alert.key}
            accessibilityRole="button"
            accessibilityLabel={scopeLabel ? `${name} · ${scopeLabel} · ${summary}` : `${name} · ${summary}`}
            onPress={() => onSelect(alert)}
            style={({ pressed }) => [styles.listRow, pressed && styles.pressed]}
            testID={`botGroup.failureSheet.item.${alert.key}`}
          >
            <View style={styles.listRowBody}>
              <View style={styles.listRowHeader}>
                <CircleAlert size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.statusError} />
                <Text numberOfLines={1} style={styles.listRowTitle}>{name}</Text>
                {scopeLabel ? <Text numberOfLines={1} style={styles.listRowScope}>· {scopeLabel}</Text> : null}
              </View>
              <Text numberOfLines={2} ellipsizeMode="tail" style={styles.listRowSummary}>
                {summary}
              </Text>
            </View>
            <ChevronRight size={iconSize.xs} strokeWidth={iconStroke.regular} color={colors.textTertiary} />
          </Pressable>
        );
      })}
    </>
  );
}

export function GroupThreadUpdateRows({
  threads,
  onSelect,
}: {
  threads: readonly BotGroupThreadSummary[];
  onSelect: (thread: BotGroupThreadSummary) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const titleLabels = {
    kinds: {
      task: t('groupChat.thread.rootKind.task'),
      image: t('groupChat.thread.rootKind.image'),
      video: t('groupChat.thread.rootKind.video'),
      audio: t('groupChat.thread.rootKind.audio'),
      file: t('groupChat.thread.rootKind.file'),
      share: t('groupChat.thread.rootKind.share'),
      card: t('groupChat.thread.rootKind.card'),
    },
    empty: t('groupChat.thread.emptyReply'),
  };
  return (
    <>
      {threads.map((thread) => {
        const title = formatBotGroupThreadRootTitle(thread, titleLabels);
        return (
          <Pressable
            key={thread.rootId}
            accessibilityRole="button"
            accessibilityLabel={title}
            onPress={() => onSelect(thread)}
            style={({ pressed }) => [styles.threadRow, pressed && styles.pressed]}
            testID={`botGroup.threadUpdate.${thread.rootId}`}
          >
            <Text numberOfLines={1} ellipsizeMode="tail" style={styles.threadTitle}>
              {title}
            </Text>
            <ChevronRight size={iconSize.xs} strokeWidth={iconStroke.regular} color={colors.textTertiary} />
          </Pressable>
        );
      })}
    </>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  dot: {
    width: 6,
    height: 6,
    borderRadius: radius.pill,
    backgroundColor: colors.statusError,
    flexShrink: 0,
  },
  pressed: {
    opacity: 0.72,
  },
  inlineButton: {
    minHeight: 32,
    paddingTop: spacing.xs,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    maxWidth: '100%',
    flexShrink: 1,
  },
  inlineLabel: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    color: colors.textSecondary,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    maxWidth: '100%',
    minHeight: 36,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceElevated,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    overflow: 'hidden',
  },
  pillMain: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 1,
    minWidth: 0,
    minHeight: 36,
    paddingLeft: spacing.md,
    paddingRight: spacing.sm + 2,
  },
  singleSegment: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    flexShrink: 1,
    minWidth: 0,
  },
  multiSegments: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm + 2,
  },
  multiSegmentItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  pillLabel: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
    color: colors.textPrimary,
  },
  pillCountMuted: {
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    color: colors.textSecondary,
  },
  pillCountPrimary: {
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
    color: colors.textPrimary,
  },
  pillDivider: {
    width: StyleSheet.hairlineWidth,
    height: 16,
    backgroundColor: colors.border,
  },
  pillDismiss: {
    width: 32,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  sheetScroll: {
    flex: 1,
  },
  sheetContent: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xl,
    gap: spacing.md,
  },
  section: {
    gap: spacing.xs,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    paddingVertical: spacing.xs,
  },
  sectionTitle: {
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
    color: colors.textPrimary,
  },
  sectionCount: {
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    color: colors.textTertiary,
  },
  sectionBody: {
    gap: spacing.xs,
  },
  listRow: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.xs + 2,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  listRowBody: {
    flex: 1,
    minWidth: 0,
    gap: spacing.xs,
  },
  listRowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
  },
  listRowTitle: {
    flexShrink: 1,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
    fontWeight: fontWeight.medium,
    color: colors.textPrimary,
  },
  listRowScope: {
    flexShrink: 0,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    color: colors.textTertiary,
  },
  listRowSummary: {
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    color: colors.textSecondary,
  },
  threadRow: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.xs + 2,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  threadTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
    fontWeight: fontWeight.regular,
    color: colors.textPrimary,
  },
});
