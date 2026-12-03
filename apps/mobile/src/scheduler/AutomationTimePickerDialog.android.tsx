import { useMemo } from 'react';
import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Host, TimePickerDialog, type TimePickerElementColors } from '@expo/ui/jetpack-compose';
import { useTheme } from '@/theme';
import { parseClockParts } from './automationsModel';
import type { AutomationTimePickerDialogProps } from './AutomationTimePickerDialog';

function clockToDate(clock: string): Date {
  const { hour, minute } = parseClockParts(clock);
  const date = new Date();
  date.setHours(Number(hour), Number(minute), 0, 0);
  return date;
}

function dateToClock(date: Date): string | null {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Native Android Material 3 TimePickerDialog via `@expo/ui/jetpack-compose`.
 * Mirrors iOS's compact `DatePicker(hourAndMinute)` popup without adding extra
 * quick-chip rows or native dependencies.
 */
export function AutomationTimePickerDialog({
  visible,
  clock,
  onSelect,
  onDismiss,
}: AutomationTimePickerDialogProps) {
  const { t } = useTranslation();
  const { colors, mode } = useTheme();

  const initialDate = useMemo(() => clockToDate(clock).toISOString(), [clock]);

  const elementColors = useMemo<TimePickerElementColors>(
    () => ({
      containerColor: colors.surfaceElevated,
      clockDialColor: colors.surfaceChip,
      clockDialSelectedContentColor: colors.ctaText,
      clockDialContentColor: colors.textPrimary,
      selectorColor: colors.cta,
      timeSelectorSelectedContainerColor: colors.cta,
      timeSelectorSelectedContentColor: colors.ctaText,
      timeSelectorContainerColor: colors.surfaceChip,
      timeSelectorContentColor: colors.textPrimary,
    }),
    [colors],
  );

  if (!visible) return null;

  return (
    <View pointerEvents="none" style={styles.anchor}>
      <Host colorScheme={mode} seedColor={colors.textPrimary} style={styles.host}>
        <TimePickerDialog
          initialDate={initialDate}
          is24Hour
          confirmButtonLabel={t('taskTags.done')}
          dismissButtonLabel={t('automations.actions.cancel')}
          color={colors.textPrimary}
          elementColors={elementColors}
          onDateSelected={(nextDate) => {
            const nextClock = dateToClock(nextDate);
            if (nextClock) onSelect(nextClock);
            onDismiss();
          }}
          onDismissRequest={onDismiss}
        />
      </Host>
    </View>
  );
}

const styles = StyleSheet.create({
  anchor: {
    height: 0,
    position: 'absolute',
    width: 0,
  },
  host: {
    height: 0,
    width: 0,
  },
});
