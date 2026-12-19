import { Host } from '@expo/ui';
import { DateTimePicker, Column } from '@expo/ui/jetpack-compose';
import { useTheme } from '@/theme';
import type { TaskSnoozeDatePickerProps } from './TaskSnoozeDatePicker';
import { useAndroidSnoozeInputs } from './useAndroidSnoozeInputs';

export function TaskSnoozeDatePicker({ date, onChange, minimumDate, maximumDate }: TaskSnoozeDatePickerProps) {
  const { mode, colors } = useTheme();
  const initial = date ?? minimumDate;
  const { day, time } = useAndroidSnoozeInputs(initial, date, onChange);
  return <Host matchContents={{ vertical: true }} colorScheme={mode} seedColor={colors.textPrimary}>
    <Column>
      <DateTimePicker {...day} displayedComponents="date"
        selectableDates={{ start: minimumDate, end: maximumDate }} showTitle={false} />
      <DateTimePicker {...time} displayedComponents="hourAndMinute" variant="input" />
    </Column>
  </Host>;
}
