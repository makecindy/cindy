import { ActivityIndicator, StyleSheet } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { lineHeight, spacing, typeScale } from '@/theme/tokens';

/**
 * 工作区候选的空态。
 *
 * 登记目录 / 别名清单还没读完时候选清单是不完整的,此时给加载态而不是
 * 「没有结果」—— 否则用户会先看到一个随后又消失的错误结论。
 */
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
  // 成句说明:§3「说明、提示」档 13/18 · textSecondary。
  emptyText: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
  },
});
