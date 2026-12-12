import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { ChevronDown } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import {
  isBotGroupRuntimeFailureCode,
  readBotGroupRuntimeFailureReason,
  type BotGroupExecutionFailureView,
  type BotGroupMemberView,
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
  sheetScroll: {
    flex: 1,
  },
  sheetContent: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xl,
    gap: spacing.md,
  },
});
