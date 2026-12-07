import { ActivityIndicator, StyleSheet } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { lineHeight, spacing, typeScale } from '@/theme/tokens';

export function WorkspaceSearchEmptyState({
  pending,
  hasQuery,
}: {
  pending: boolean;
  hasQuery: boolean;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  if (pending) {
    return <ActivityIndicator color={colors.textSecondary} size="small" />;
  }
  return (
    <Text style={styles.emptyText}>
      {hasQuery
        ? t('devices.presentation.sessionList.context.noResults')
        : t('session.new.noProjects')}
    </Text>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  emptyText: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
  },
});
