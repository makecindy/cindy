import { ErrorNotice } from '@/components/ErrorNotice';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, ChevronRight, ChevronsUpDown } from 'lucide-react-native';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';
import { Text, TextInput } from '@/components/AppText';
import { NativePullDownMenu, usesNativePullDownMenu } from '@/platform/chrome';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import type {
  MobileGoalLimitsInput,
  MobileGoalStatus,
  MobileGoalStatusPayload,
} from '@cindy/maker-shared/device-link-contract';
import { GOAL_STATUS_LABEL, goalReasonText, goalStatusLabel } from '@/session/goalStatusLabel';
import { clearGoalFormDraft, readGoalFormDraft, writeGoalFormDraft } from '@/session/contextSheetGoalDraft';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';

const MAX_TURNS_PRESETS = [10, 20, 50, 100];
const BUDGET_PRESETS = [500_000, 1_000_000, 2_000_000, 5_000_000];
const NO_PROGRESS_PRESETS = [2, 3, 5];

const DEFAULT_GOAL_LIMITS: MobileGoalLimitsInput = {
  budgetTokens: null,
  maxTurns: null,
  noProgressLimit: 3,
};

function formatTokenPreset(n: number): string {
  if (n % 1_000_000 === 0) return `${n / 1_000_000}M`;
  if (n % 1000 === 0) return `${n / 1000}K`;
  return String(n);
}

export { GOAL_STATUS_LABEL, goalReasonText, goalStatusLabel };

export interface ContextSheetGoalViewProps {
  goal: MobileGoalStatusPayload | null | undefined;
  busy: boolean;
  error: string | null;
  onSetGoal: (input: { objective: string; limits?: MobileGoalLimitsInput }) => void;
  onPauseGoal: () => void;
  onResumeGoal: () => void;
  onClearGoal: () => void;
  initialObjective?: string;
  initial?: { objective: string; limits?: MobileGoalLimitsInput };
  draftKey?: string;
  testID?: string;
}

export function ContextSheetGoalView({
  goal,
  busy,
  error,
  onSetGoal,
  onPauseGoal,
  onResumeGoal,
  onClearGoal,
  initialObjective,
  initial,
  testID,
  draftKey,
}: ContextSheetGoalViewProps) {
  const hasGoal = goal != null;
  useEffect(() => {
    if (hasGoal && draftKey) clearGoalFormDraft(draftKey);
  }, [draftKey, hasGoal]);
  return goal ? (
    <GoalStatusView
      busy={busy}
      error={error}
      goal={goal}
      onClearGoal={onClearGoal}
      onPauseGoal={onPauseGoal}
      onResumeGoal={onResumeGoal}
      testID={testID}
    />
  ) : (
    <ContextSheetGoalCreateForm
      busy={busy}
      draftKey={draftKey}
      error={error}
      initial={initial ?? (initialObjective ? { objective: initialObjective } : undefined)}
      onSetGoal={onSetGoal}
      testID={testID}
    />
  );
}

export function ContextSheetGoalCreateForm({
  busy,
  disabled = false,
  disabledHint,
  error,
  onSetGoal,
  testID,
  draftKey,
  initial: initialProp,
}: Pick<ContextSheetGoalViewProps, 'busy' | 'draftKey' | 'error' | 'onSetGoal' | 'testID'> & {
  initial?: { objective: string; limits?: MobileGoalLimitsInput };
  disabled?: boolean;
  disabledHint?: string;
}) {
  const styles = useThemedStyles(makeGoalStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const draft = draftKey ? readGoalFormDraft(draftKey) : null;
  const initial = draft
    ? { objective: draft.objective, limits: draft.limitsTouched ? draft.limits : undefined }
    : initialProp;
  const [objective, setObjective] = useState(initial?.objective ?? '');
  const [limits, setLimits] = useState<MobileGoalLimitsInput>(initial?.limits ?? DEFAULT_GOAL_LIMITS);
  const [limitsTouched, setLimitsTouched] = useState(initial?.limits != null);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const patchLimits = (patch: Partial<MobileGoalLimitsInput>) => {
    setLimitsTouched(true);
    setLimits((current) => ({ ...current, ...patch }));
    if (draftKey) writeGoalFormDraft(draftKey, { objective, limits: { ...limits, ...patch }, limitsTouched: true });
  };

  const changeObjective = (next: string) => {
    setObjective(next);
    if (draftKey) writeGoalFormDraft(draftKey, { objective: next, limits, limitsTouched });
  };

  const submit = () => {
    const trimmed = objective.trim();
    if (!trimmed || busy || disabled) return;
    onSetGoal({ objective: trimmed, ...(limitsTouched ? { limits } : {}) });
    if (draftKey) clearGoalFormDraft(draftKey);
  };

  return (
    <View testID={testID}>
      <Text style={styles.groupLabel}>{t('interaction.contextSheet.goalLabel')}</Text>
      <TextInput
        accessibilityLabel={t('interaction.contextSheet.goalObjectiveAccessibility')}
        editable={!busy}
        multiline
        onChangeText={changeObjective}
        placeholder={t('interaction.contextSheet.goalPlaceholder')}
        placeholderTextColor={colors.textPlaceholder}
        selectionColor={colors.inputCaret}
        cursorColor={colors.inputCaret}
        style={styles.objectiveInput}
        testID="contextSheet.goalObjectiveInput"
        value={objective}
      />
      <Pressable
        accessibilityLabel={t('interaction.contextSheet.advancedSettings')}
        accessibilityRole="button"
        accessibilityState={{ expanded: advancedOpen }}
        onPress={() => setAdvancedOpen((open) => !open)}
        style={({ pressed }) => [styles.advancedToggle, pressed && styles.pressed]}
        testID="contextSheet.goalAdvancedToggle"
      >
        <Text style={styles.advancedToggleText}>{t('interaction.contextSheet.advancedSettings')}</Text>
        {advancedOpen
          ? <ChevronDown color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
          : <ChevronRight color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />}
      </Pressable>
      {advancedOpen ? (
        <>
          <Text style={styles.hintText}>{t('interaction.contextSheet.limitsHint')}</Text>
          <LimitOptionsRow
            disabled={busy}
            format={(n) => String(n)}
            label={t('interaction.contextSheet.maxTurns')}
            onSelect={(next) => patchLimits({ maxTurns: next })}
            presets={MAX_TURNS_PRESETS}
            testID="contextSheet.goalMaxTurnsOptions"
            value={limits.maxTurns}
          />
          <LimitOptionsRow
            disabled={busy}
            format={formatTokenPreset}
            label={t('interaction.contextSheet.tokenBudget')}
            onSelect={(next) => patchLimits({ budgetTokens: next })}
            presets={BUDGET_PRESETS}
            testID="contextSheet.goalBudgetOptions"
            value={limits.budgetTokens}
          />
          <LimitOptionsRow
            disabled={busy}
            format={(n) => String(n)}
            label={t('interaction.contextSheet.noProgressLimit')}
            onSelect={(next) => patchLimits({ noProgressLimit: next })}
            presets={NO_PROGRESS_PRESETS}
            testID="contextSheet.goalNoProgressOptions"
            value={limits.noProgressLimit}
          />
        </>
      ) : null}
      {error ? (
        <ErrorNotice message={error} />
      ) : disabled && disabledHint ? (
        <Text style={styles.hintText} testID="contextSheet.goalDisabledHint">{disabledHint}</Text>
      ) : null}
      <Pressable
        accessibilityHint={disabled ? disabledHint : undefined}
        accessibilityLabel={t('interaction.contextSheet.startGoal')}
        accessibilityRole="button"
        accessibilityState={{ busy, disabled: busy || disabled || !objective.trim() }}
        disabled={busy || disabled || !objective.trim()}
        onPress={submit}
        style={({ pressed }) => [
          styles.ctaButton,
          (busy || disabled || !objective.trim()) && styles.ctaButtonDisabled,
          pressed && styles.pressed,
        ]}
        testID="contextSheet.goalStartButton"
      >
        {busy ? (
          <ActivityIndicator color={colors.ctaText} size="small" />
        ) : (
          <Text style={styles.ctaLabel}>{t('interaction.contextSheet.startGoal')}</Text>
        )}
      </Pressable>
    </View>
  );
}

function GoalStatusView({
  busy,
  error,
  goal,
  onClearGoal,
  onPauseGoal,
  onResumeGoal,
  testID,
}: {
  busy: boolean;
  error: string | null;
  goal: MobileGoalStatusPayload;
  onClearGoal: () => void;
  onPauseGoal: () => void;
  onResumeGoal: () => void;
  testID?: string;
}) {
  const styles = useThemedStyles(makeGoalStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const canPause = goal.status === 'active';
  const canResume = goal.status === 'paused' || goal.status === 'blocked' || goal.status === 'usageLimited';
  const turnsText = `${goal.turnsUsed}${goal.maxTurns !== null ? ` / ${goal.maxTurns}` : ''}`;
  const tokensText = `${formatTokens(goal.tokensUsed)}${goal.budgetTokens !== null ? ` / ${formatTokens(goal.budgetTokens)}` : ''}`;
  const reasonText = goalReasonText(goal.lastReason);
  return (
    <View testID={testID}>
      <Text style={styles.groupLabel} testID="contextSheet.goalStatusLabel">
        {goalStatusLabel(goal.status, goal.lastReason)}
      </Text>
      <Text style={styles.objectiveText} testID="contextSheet.goalObjectiveText">{goal.objective}</Text>
      <Text style={styles.statusMeta}>
        {t('interaction.contextSheet.goalMeta', { turns: turnsText, tokens: tokensText })}
      </Text>
      {reasonText ? <Text style={styles.hintText}>{reasonText}</Text> : null}
      {error ? <ErrorNotice message={error} /> : null}
      <View style={styles.actionGroup}>
        {canPause ? (
          <GoalActionButton busy={busy} label={t('interaction.contextSheet.pause')} onPress={onPauseGoal} testID="contextSheet.goalPauseButton" />
        ) : null}
        {canResume ? (
          <GoalActionButton busy={busy} label={t('interaction.contextSheet.resume')} onPress={onResumeGoal} testID="contextSheet.goalResumeButton" />
        ) : null}
        {canPause || canResume ? <View style={styles.separator} /> : null}
        <GoalActionButton
          busy={busy}
          label={t('interaction.contextSheet.clearGoal')}
          onPress={onClearGoal}
          testID="contextSheet.goalClearButton"
          textColor={colors.statusRecording}
        />
      </View>
    </View>
  );
}

function GoalActionButton({
  busy,
  label,
  onPress,
  testID,
  textColor,
}: {
  busy: boolean;
  label: string;
  onPress: () => void;
  testID?: string;
  textColor?: string;
}) {
  const styles = useThemedStyles(makeGoalStyles);
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled: busy }}
      disabled={busy}
      onPress={onPress}
      style={({ pressed }) => [styles.actionRow, pressed && styles.pressed, busy && styles.ctaButtonDisabled]}
      testID={testID}
    >
      <Text style={[styles.actionRowText, textColor ? { color: textColor } : null]}>{label}</Text>
    </Pressable>
  );
}

function LimitOptionsRow({
  label,
  presets,
  value,
  onSelect,
  format,
  disabled,
  testID,
}: {
  label: string;
  presets: number[];
  value: number | null;
  onSelect: (value: number | null) => void;
  format: (n: number) => string;
  disabled?: boolean;
  testID?: string;
}) {
  const styles = useThemedStyles(makeGoalStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const nativeMenu = usesNativePullDownMenu();
  const options = value != null && !presets.includes(value) ? [value, ...presets] : presets;
  const unlimited = t('interaction.contextSheet.unlimited');
  const currentLabel = value === null ? unlimited : format(value);
  const choose = (id: string) => {
    if (disabled) return;
    if (id === 'unlimited') onSelect(null);
    else {
      const next = Number(id);
      if (options.includes(next)) onSelect(next);
    }
    setExpanded(false);
  };
  const choices = [
    ...options.map((option) => ({ id: String(option), title: format(option), selected: value === option })),
    { id: 'unlimited', title: unlimited, selected: value === null },
  ];
  return (
    <View testID={testID}>
      <NativePullDownMenu
        disabled={disabled}
        actions={choices.map((choice) => ({
          id: choice.id,
          title: choice.title,
          state: choice.selected ? 'on' : 'off',
          disabled,
        }))}
        onAction={choose}
        testID={`${testID}.menu`}
      >
        <Pressable
          accessibilityLabel={`${label}, ${currentLabel}`}
          accessibilityRole="button"
          accessibilityState={{ disabled: !!disabled, expanded: nativeMenu ? undefined : expanded }}
          disabled={disabled}
          onPress={() => {
            if (!nativeMenu) setExpanded((open) => !open);
          }}
          style={({ pressed }) => [styles.limitRow, disabled && styles.ctaButtonDisabled, pressed && styles.pressed]}
          testID={`${testID}.trigger`}
        >
          <Text numberOfLines={1} style={styles.limitLabel}>{label}</Text>
          <Text numberOfLines={1} style={styles.limitValue}>{currentLabel}</Text>
          <ChevronsUpDown color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
        </Pressable>
      </NativePullDownMenu>
      {!nativeMenu && expanded
        ? choices.map((choice) => (
            <Pressable
              accessibilityLabel={choice.title}
              accessibilityRole="button"
              accessibilityState={{ disabled: !!disabled, selected: choice.selected }}
              disabled={disabled}
              key={choice.id}
              onPress={() => choose(choice.id)}
              style={({ pressed }) => [styles.limitChoice, pressed && styles.pressed]}
              testID={`${testID}.option.${choice.id}`}
            >
              <Text numberOfLines={1} style={styles.limitChoiceText}>{choice.title}</Text>
              {choice.selected ? (
                <Check color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.medium} />
              ) : null}
            </Pressable>
          ))
        : null}
    </View>
  );
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

function makeGoalStyles(colors: ThemeColors) {
  return {
    groupLabel: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.caption,
      paddingTop: spacing.lg,
    },
    objectiveInput: {
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      color: colors.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      marginTop: spacing.sm,
      minHeight: 120,
      padding: spacing.lg,
      textAlignVertical: 'top' as const,
    },
    advancedToggle: {
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      gap: spacing.sm,
      justifyContent: 'space-between' as const,
      marginTop: spacing.md,
      minHeight: 44,
      paddingVertical: spacing.sm,
    },
    advancedToggleText: {
      color: colors.textPrimary,
      flex: 1,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    limitRow: {
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      gap: spacing.sm,
      minHeight: 44,
    },
    limitLabel: {
      color: colors.textPrimary,
      flex: 1,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    limitValue: {
      color: colors.textSecondary,
      flexShrink: 1,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.regular,
    },
    limitChoice: {
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      gap: spacing.sm,
      minHeight: 44,
      paddingLeft: spacing.lg,
    },
    limitChoiceText: {
      color: colors.textPrimary,
      flex: 1,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
    },
    hintText: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      paddingTop: spacing.sm,
    },
    errorText: {
      color: colors.errorText,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      paddingTop: spacing.md,
    },
    ctaButton: {
      alignItems: 'center' as const,
      backgroundColor: colors.cta,
      borderRadius: radius.pill,
      minHeight: 50,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
      justifyContent: 'center' as const,
      marginTop: spacing.xl,
    },
    ctaButtonDisabled: {
      opacity: 0.4,
    },
    ctaLabel: {
      color: colors.ctaText,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    pressed: mobileInteractionStyles.pressed,
    statusMeta: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      paddingTop: spacing.xs,
    },
    objectiveText: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      paddingTop: spacing.sm,
    },
    actionGroup: {
      paddingTop: spacing.lg,
    },
    separator: {
      backgroundColor: colors.border,
      height: StyleSheet.hairlineWidth,
    },
    actionRow: {
      justifyContent: 'center' as const,
      minHeight: 44,
    },
    actionRowText: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
  };
}
