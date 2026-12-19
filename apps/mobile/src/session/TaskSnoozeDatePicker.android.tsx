import { useEffect, useState } from 'react';
import { Dimensions, StyleSheet, View, useWindowDimensions } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Host } from '@expo/ui';
import { DateTimePicker, Column } from '@expo/ui/jetpack-compose';
import { parseTaskSnoozeTime, toLocalDateTimeValue } from '@cindy/maker-shared/task-snooze-options';
import { Text, TextInput } from '@/components/AppText';
import { radius, spacing, textStyles, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import type { TaskSnoozeDatePickerProps } from './TaskSnoozeDatePicker';

const TABLET_SHORT_EDGE = 600;
const CALENDAR_WIDTH = 360;
const MIN_INLINE_PICKER_WINDOW_HEIGHT = 480;
const DATE_TIME_FORMAT = 'YYYY-MM-DD HH:mm';

export function TaskSnoozeDatePicker(props: TaskSnoozeDatePickerProps) {
  const { width, height } = useWindowDimensions();
  const screen = Dimensions.get('screen');
  const compact = Math.min(screen.width, screen.height) >= TABLET_SHORT_EDGE
    && (width < CALENDAR_WIDTH + 4 * spacing.md || height < MIN_INLINE_PICKER_WINDOW_HEIGHT);
  const [keepCompact, setKeepCompact] = useState(compact);
  useEffect(() => {
    if (compact) setKeepCompact(true);
  }, [compact]);

  return compact || keepCompact
    ? <CompactSnoozeDateInput {...props} />
    : <InlineSnoozeDatePicker {...props} />;
}

function CompactSnoozeDateInput({ date, onChange, minimumDate }: TaskSnoozeDatePickerProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [draft, setDraft] = useState(() => date ? toLocalDateTimeValue(date).replace('T', ' ') : '');

  return <View style={styles.inputGroup}>
    <Text style={styles.format} importantForAccessibility="no">{DATE_TIME_FORMAT}</Text>
    <TextInput value={draft}
      onChangeText={value => {
        setDraft(value);
        onChange(parseTaskSnoozeTime(value.trim().replace(' ', 'T'), minimumDate.getTime()));
      }}
      style={styles.input}
      autoCapitalize="none"
      autoCorrect={false}
      spellCheck={false}
      placeholder={DATE_TIME_FORMAT}
      placeholderTextColor={colors.textPlaceholder}
      accessibilityLabel={t('devices.list.menu.inbox.snooze')}
      accessibilityHint={DATE_TIME_FORMAT}
      testID="home.snoozeCompactDate"
    />
  </View>;
}

function InlineSnoozeDatePicker({ date, onChange, minimumDate, maximumDate }: TaskSnoozeDatePickerProps) {
  const { mode, colors } = useTheme();
  const initial = date ?? minimumDate;
  const day = new Date(Date.UTC(initial.getFullYear(), initial.getMonth(), initial.getDate()));
  return <Host matchContents={{ vertical: true }} colorScheme={mode} seedColor={colors.textPrimary}>
    <Column>
      <DateTimePicker initialDate={day.toISOString()} displayedComponents="date"
        selectableDates={{ start: minimumDate, end: maximumDate }} showTitle={false}
        onDateSelected={value => {
          if (!value) return onChange(null);
          const next = new Date(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate(), initial.getHours(), initial.getMinutes());
          if (next.getTime() !== date?.getTime()) onChange(next);
        }} />
      <DateTimePicker initialDate={initial.toISOString()} displayedComponents="hourAndMinute" variant="input"
        onDateSelected={value => {
          if (!value) return onChange(null);
          const next = new Date(initial);
          next.setHours(value.getHours(), value.getMinutes(), 0, 0);
          if (next.getTime() !== date?.getTime()) onChange(next);
        }} />
    </Column>
  </Host>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  inputGroup: { gap: spacing.xs, paddingHorizontal: spacing.sm },
  format: { ...textStyles.caption, color: colors.textSecondary },
  input: {
    ...textStyles.body, color: colors.textPrimary, backgroundColor: colors.surfaceChip,
    borderRadius: radius.control, minHeight: 48, paddingHorizontal: spacing.md, paddingVertical: spacing.sm,
    fontVariant: ['tabular-nums'],
  },
});
