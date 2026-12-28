import { useEffect, useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { ChevronDown, ChevronRight, Clock3 } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { AgentErrorDetailBody } from './AgentErrorDetails';

interface WaitAction {
  label: string;
  onPress(): void;
  testID: string;
}

export function AutoContinueNotice({
  title, status, testID, message, footer, changeModel, cancel, busy, disabledReason, suggestion, detailActions, onDiagnose,
}: {
  title: string;
  status: ReactNode;
  footer?: ReactNode;
  testID: string;
  message: string;
  changeModel?: WaitAction;
  cancel?: WaitAction;
  busy?: boolean;
  disabledReason?: string | null;
  suggestion?: string;
  detailActions: ReactNode;
  onDiagnose?: () => void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { setExpanded(false); }, [message]);
  const Chevron = expanded ? ChevronDown : ChevronRight;
  function action(item: WaitAction, primary: boolean) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ busy: !!busy, disabled: !!disabledReason }}
        accessibilityHint={disabledReason ?? undefined}
        disabled={!!disabledReason}
        testID={item.testID}
        onPress={item.onPress}
        style={({ pressed }) => [
          styles.action, primary && styles.primary,
          !!disabledReason && styles.disabled, pressed && mobileInteractionStyles.pressed,
        ]}
      >
        <Text style={[styles.label, primary && styles.primaryLabel]}>{item.label}</Text>
      </Pressable>
    );
  }

  return (
    <View style={styles.card} testID="queue.inline.error">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityHint={t(expanded ? 'session.tail.hideErrorDetails' : 'session.tail.showErrorDetails')}
        onPress={() => setExpanded(value => !value)}
        testID="queue.inline.waitDetails"
        style={({ pressed }) => [styles.heading, pressed && mobileInteractionStyles.pressed]}
      >
        <View style={styles.clock}>
          <Clock3 color={colors.statusAccent} size={iconSize.action} strokeWidth={iconStroke.regular} />
        </View>
        <View style={styles.copy} testID={testID}>
          <Text style={styles.title}>{title}</Text>
          <Text style={styles.status}>{status}</Text>
        </View>
        <Chevron color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
      </Pressable>
      {changeModel || cancel ? (
        <View style={styles.actions}>
          {changeModel ? action(changeModel, true) : null}
          {cancel ? action(cancel, false) : null}
        </View>
      ) : null}
      {disabledReason ? <Text style={styles.status} testID="queue.inline.errorDisabledReason">{disabledReason}</Text> : null}
      {footer}
      {expanded ? (
        <View>
          {suggestion ? <Text style={styles.status}>{suggestion}</Text> : null}
          <AgentErrorDetailBody message={message} actions={detailActions} onDiagnose={onDiagnose} />
        </View>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  card: {
    backgroundColor: colors.surfaceElevated,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    borderRadius: radius.container,
    padding: spacing.lg,
    gap: spacing.md,
  },
  heading: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  clock: {
    backgroundColor: colors.surface, width: 36, height: 36, borderRadius: radius.pill,
    alignItems: 'center', justifyContent: 'center',
  },
  copy: { flex: 1, minWidth: 0, gap: spacing.xs },
  title: {
    color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body,
    fontWeight: fontWeight.semibold,
  },
  status: {
    color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption,
    fontVariant: ['tabular-nums'],
  },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  action: {
    minHeight: 44, maxWidth: '100%', flexBasis: 146, flexGrow: 1, paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm, alignItems: 'center', justifyContent: 'center',
    borderRadius: radius.pill, backgroundColor: colors.surfaceChip,
  },
  primary: { backgroundColor: colors.cta },
  label: { color: colors.textPrimary, fontSize: typeScale.bodySmall, fontWeight: fontWeight.medium,
    lineHeight: lineHeight.bodySmall, textAlign: 'center' },
  primaryLabel: { color: colors.ctaText },
  disabled: { opacity: 0.5 },
});
