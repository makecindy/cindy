import { playHaptic } from '@/platform/haptics';
import SegmentedControl from '@expo/ui/community/segmented-control';
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { MainWindowOptionButton } from '@/components/MobilePrimitives';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { radius, spacing } from '@/theme/tokens';

export interface FileBrowserSegmentOption<T extends string> {
  value: T;
  label: string;
  accessibilityLabel?: string;
  testID?: string;
}

export function FileBrowserSegmentedControl<T extends string>({
  accessibilityLabel,
  disabled = false,
  fullTouchTargets = false,
  onChange,
  options,
  style,
  testID,
  value,
}: {
  accessibilityLabel: string;
  disabled?: boolean;
  fullTouchTargets?: boolean;
  onChange(next: T): void;
  options: readonly FileBrowserSegmentOption<T>[];
  style?: StyleProp<ViewStyle>;
  testID?: string;
  value: T;
}) {
  const styles = useThemedStyles(makeStyles);
  const { mode } = useTheme();
  const selectedIndex = options.findIndex((option) => option.value === value);

  if (Platform.OS === 'ios' && !fullTouchTargets) {
    return (
      <View accessibilityLabel={accessibilityLabel} style={style} testID={testID}>
        <SegmentedControl
          accessibilityLabel={accessibilityLabel}
          appearance={mode}
          enabled={!disabled}
          onChange={({ nativeEvent }) => {
            const next = options[nativeEvent.selectedSegmentIndex];
            if (next && next.value !== value) { playHaptic('selection'); onChange(next.value); }
          }}
          selectedIndex={selectedIndex}
          style={styles.native}
          values={options.map((option) => option.label)}
        />
      </View>
    );
  }

  return (
    <View
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="tablist"
      style={[styles.track, style]}
      testID={testID}
    >
      {options.map((option) => (
        <MainWindowOptionButton
          accessibilityLabel={option.accessibilityLabel ?? option.label}
          accessibilityRole="tab"
          density="default"
          disabled={disabled}
          key={option.value}
          label={option.label}
          onPress={() => {
            if (option.value !== value) playHaptic('selection');
            onChange(option.value);
          }}
          selected={option.value === value}
          style={styles.option}
          testID={option.testID}
          variant="segmented"
        />
      ))}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  native: { height: 44 },
  track: {
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.pill,
    flexDirection: 'row',
    padding: spacing.xs,
  },
  option: { flex: 1, minHeight: 44 },
});
