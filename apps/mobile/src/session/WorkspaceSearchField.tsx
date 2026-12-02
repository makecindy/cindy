import { StyleSheet } from 'react-native';
import { Search, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';
import { TextInput } from '@/components/AppText';
import {
  iconSize,
  iconStroke,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';

export interface WorkspaceSearchFieldProps {
  value: string;
  placeholder: string;
  disabled?: boolean;
  onChange(value: string): void;
}

/** React Native fallback for platforms without a public native search field. */
export function WorkspaceSearchField(p: WorkspaceSearchFieldProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.container}>
      <Search color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
      <TextInput
        value={p.value}
        onChangeText={p.onChange}
        placeholder={p.placeholder}
        accessibilityLabel={p.placeholder}
        placeholderTextColor={colors.textPlaceholder}
        editable={!p.disabled}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        style={styles.input}
        testID="newSession.workspaceSearch"
      />
      {p.value ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('devices.detail.search.clearA11y')}
          disabled={p.disabled}
          hitSlop={4}
          onPress={() => p.onChange('')}
          style={({ pressed }) => [styles.clear, pressed && styles.pressed]}
          testID="newSession.workspaceSearchClear"
        >
          <X color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
        </Pressable>
      ) : null}
    </View>
  );
}

const makeStyles = (c: ThemeColors) => StyleSheet.create({
  // 与文件浏览器搜索框同一外观：胶囊 + 抬层底 + 1px 描边，44 高。
  container: {
    alignItems: 'center',
    backgroundColor: c.surfaceElevated,
    borderColor: c.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 44,
    paddingHorizontal: spacing.md,
  },
  input: {
    color: c.textPrimary,
    flex: 1,
    fontSize: typeScale.bodySmall,
    minWidth: 0,
    paddingVertical: spacing.sm,
  },
  clear: {
    alignItems: 'center',
    height: 36,
    justifyContent: 'center',
    width: 36,
  },
  pressed: { opacity: 0.6 },
});
