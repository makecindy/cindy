import { ActivityIndicator, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { spacing, useTheme } from '@/theme';

export function FileBrowserEmptyState({ loading, hintStyle }: { loading: boolean; hintStyle?: StyleProp<ViewStyle> }) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  if (!loading) return <Text style={hintStyle}>{t('files.browser.folderEmpty')}</Text>;
  return (
    <View style={styles.loading}>
      <ActivityIndicator color={colors.textTertiary} />
    </View>
  );
}

const styles = StyleSheet.create({
  loading: { alignItems: 'center', padding: spacing.lg },
});
