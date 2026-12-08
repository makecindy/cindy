import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { ChevronDown, ChevronRight, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import {
  isBotGroupRuntimeFailureCode,
  readBotGroupRuntimeFailureReason,
  type BotGroupExecutionFailureView,
  type BotGroupFailureAlert,
} from '@cindy/maker-shared/botGroupChat';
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

/**
 * Scheme C compact single-line failure note placed on the same footer row as the
 * thread summary beneath its source message. Tapping opens `BotGroupInlineFailureSheet`.
 */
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

/**
 * Detail sheet opened when tapping `BotGroupInlineFailureNote`, showing full
 * actionable guidance and optional local diagnostics for each failed companion.
 */
export function BotGroupInlineFailureSheet({
  visible,
  failures,
  onClose,
}: {
  visible: boolean;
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

/**
 * Bottom-right floating locate pill for pending own companion runtime failures
 * in the current group chat (main chat or thread).
 */
export function BotGroupFailurePill({
  failures,
  onLocate,
  onOpenList,
  onDismiss,
}: {
  failures: readonly BotGroupFailureAlert[];
  onLocate: (alert: BotGroupFailureAlert) => void;
  onOpenList: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  if (!failures.length) return null;

  const single = failures.length === 1 ? failures[0]! : null;
  const label = single
    ? `${single.botName.trim()
        ? t('groupChat.failureHint.one', { name: single.botName.trim() })
        : t('groupChat.failureHint.oneAnonymous')}${single.threadRootId ? ` · ${t('groupChat.thread.title')}` : ''}`
    : t('groupChat.failureHint.many', { count: failures.length });

  return (
    <View style={styles.pill} testID="botGroup.failureHint">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        hitSlop={{ top: spacing.xs, bottom: spacing.xs, left: spacing.xs, right: 0 }}
        onPress={() => {
          if (single) onLocate(single);
          else onOpenList();
        }}
        style={({ pressed }) => [styles.pillMain, pressed && styles.pressed]}
        testID="botGroup.failureHint.action"
      >
        <View style={styles.dot} />
        <Text numberOfLines={1} ellipsizeMode="tail" style={styles.pillLabel}>
          {label}
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('groupChat.failureHint.dismissAll')}
        hitSlop={spacing.sm}
        onPress={onDismiss}
        style={({ pressed }) => [styles.pillDismiss, pressed && styles.pressed]}
        testID="botGroup.failureHint.dismiss"
      >
        <X size={iconSize.xs} strokeWidth={iconStroke.regular} color={colors.textTertiary} />
      </Pressable>
    </View>
  );
}

/**
 * Sheet listing multiple pending own companion failures with direct locate
 * actions and batch clear.
 */
export function BotGroupFailureSheet({
  visible,
  failures,
  onSelect,
  onDismissAll,
  onClose,
  onClosed,
}: {
  visible: boolean;
  failures: readonly BotGroupFailureAlert[];
  onSelect: (alert: BotGroupFailureAlert) => void;
  onDismissAll: () => void;
  onClose: () => void;
  onClosed?: () => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <CompanionSheet
      visible={visible}
      title={t('groupChat.failureHint.title')}
      trailingAction={failures.length > 0 ? {
        label: t('groupChat.failureHint.dismissAll'),
        onPress: onDismissAll,
        testID: 'botGroup.failureSheet.dismissAll',
      } : undefined}
      onClose={onClose}
      onClosed={onClosed}
      testID="botGroup.failureSheet"
    >
      <ScrollView
        style={styles.sheetScroll}
        contentContainerStyle={styles.listContent}
        showsVerticalScrollIndicator={false}
      >
        {failures.map((alert) => {
          const name = alert.botName.trim() || t('groupChat.failureHint.title');
          const scopeLabel = alert.threadRootId ? t('groupChat.thread.title') : t('groupChat.title');
          const summary = describeMobileFailureSummary(t, alert.code, alert.reason, alert.botName);
          return (
            <Pressable
              key={alert.key}
              accessibilityRole="button"
              accessibilityLabel={`${name} · ${scopeLabel} · ${summary}`}
              onPress={() => onSelect(alert)}
              style={({ pressed }) => [styles.listRow, pressed && styles.pressed]}
              testID={`botGroup.failureSheet.item.${alert.key}`}
            >
              <View style={styles.listRowBody}>
                <View style={styles.listRowHeader}>
                  <View style={styles.dot} />
                  <Text numberOfLines={1} style={styles.listRowTitle}>{name}</Text>
                  <Text numberOfLines={1} style={styles.listRowScope}>· {scopeLabel}</Text>
                </View>
                <Text numberOfLines={2} ellipsizeMode="tail" style={styles.listRowSummary}>
                  {summary}
                </Text>
              </View>
              <ChevronRight size={iconSize.xs} strokeWidth={iconStroke.regular} color={colors.textTertiary} />
            </Pressable>
          );
        })}
      </ScrollView>
    </CompanionSheet>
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
    paddingLeft: spacing.md,
    paddingRight: spacing.xs,
    gap: spacing.xs,
  },
  pillMain: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    flexShrink: 1,
    minWidth: 0,
    minHeight: 36,
  },
  pillLabel: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
    color: colors.textPrimary,
  },
  pillDismiss: {
    width: 28,
    height: 28,
    borderRadius: radius.pill,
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
  listContent: {
    paddingHorizontal: spacing.md,
    paddingTop: spacing.xs,
    paddingBottom: spacing.xl,
    gap: spacing.xs,
  },
  listRow: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.container,
    backgroundColor: colors.surfaceElevated,
    borderWidth: StyleSheet.hairlineWidth,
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
});
