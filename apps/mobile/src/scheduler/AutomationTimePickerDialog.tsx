import { useMemo } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import {
  fontWeight,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';
import { CLOCK_HOURS, CLOCK_MINUTE_STEPS, parseClockParts } from './automationsModel';

export interface AutomationTimePickerDialogProps {
  visible: boolean;
  clock: string;
  onSelect(clock: string): void;
  onDismiss(): void;
}

/**
 * Cross-platform / Web fallback inline hour & minute selector used when native Android
 * Material 3 TimePickerDialog is not available. Android uses `AutomationTimePickerDialog.android.tsx`.
 */
export function AutomationTimePickerDialog({
  visible,
  clock,
  onSelect,
  onDismiss,
}: AutomationTimePickerDialogProps) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const parts = useMemo(() => parseClockParts(clock), [clock]);

  if (!visible) return null;

  return (
    <View style={styles.container} testID="automations.form.timePicker.fallback">
      <View style={styles.group}>
        <Text style={styles.groupLabel}>{t('automations.form.hourLabel', { value: parts.hour })}</Text>
        <View style={styles.chipGrid}>
          {CLOCK_HOURS.map((hour) => {
            const selected = hour === parts.hour;
            return (
              <Pressable
                key={hour}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => onSelect(`${hour}:${parts.minute}`)}
                style={({ pressed }) => [
                  styles.chip,
                  selected && styles.chipSelected,
                  pressed && styles.pressed,
                ]}
                testID={`automations.form.clockHourOption.${hour}`}
              >
                <Text style={[styles.chipText, selected && styles.chipTextSelected]}>{hour}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={styles.group}>
        <Text style={styles.groupLabel}>{t('automations.form.minuteLabel', { value: parts.minute })}</Text>
        <View style={styles.chipGrid}>
          {CLOCK_MINUTE_STEPS.map((minute) => {
            const selected = minute === parts.minute;
            return (
              <Pressable
                key={minute}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => {
                  onSelect(`${parts.hour}:${minute}`);
                  onDismiss();
                }}
                style={({ pressed }) => [
                  styles.chip,
                  selected && styles.chipSelected,
                  pressed && styles.pressed,
                ]}
                testID={`automations.form.clockMinuteOption.${minute}`}
              >
                <Text style={[styles.chipText, selected && styles.chipTextSelected]}>{minute}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </View>
  );
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    container: {
      borderTopColor: c.border,
      borderTopWidth: StyleSheet.hairlineWidth,
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    group: {
      gap: spacing.xs,
    },
    groupLabel: {
      color: c.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    chipGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.xs,
    },
    chip: {
      alignItems: 'center',
      backgroundColor: c.surfaceChip,
      borderRadius: radius.control,
      justifyContent: 'center',
      minHeight: 32,
      minWidth: 40,
      paddingHorizontal: spacing.sm,
    },
    chipSelected: {
      backgroundColor: c.cta,
    },
    chipText: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontVariant: ['tabular-nums'],
      fontWeight: fontWeight.regular,
    },
    chipTextSelected: {
      color: c.ctaText,
      fontWeight: fontWeight.medium,
    },
    pressed: mobileInteractionStyles.pressed,
  });
