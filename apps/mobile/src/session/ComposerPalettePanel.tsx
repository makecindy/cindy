import { Children, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { fontWeight, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';

export function ComposerPalettePanel({ children, emptyText, failure, loading, onRetry, maxHeight, testID }: {
  children: ReactNode;
  emptyText: string;
  failure: 'retryable' | 'unregistered' | null;
  loading: boolean;
  onRetry(): void;
  maxHeight?: number;
  testID: string;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const hasRows = Children.count(children) > 0;
  return (
    <View style={[styles.panel, maxHeight !== undefined && { maxHeight, marginHorizontal: spacing.md, marginTop: spacing.sm }]} testID={testID}>
      <ScrollView contentContainerStyle={styles.rows} keyboardShouldPersistTaps="handled" nestedScrollEnabled>
        {loading || failure ? (
          <View style={[styles.status, hasRows && styles.divider]} accessibilityLiveRegion="polite">
            {loading ? <ActivityIndicator color={colors.textSecondary} /> : null}
            <Text style={styles.hint}>
              {loading ? t('session.common.paletteLoading')
                : failure === 'unregistered' ? t('session.recovery.projectFolderRequired')
                : t(hasRows ? 'session.recovery.partial' : 'session.recovery.listFailed')}
            </Text>
            {!loading && failure === 'retryable' ? (
              <Pressable accessibilityRole="button" onPress={onRetry} testID={testID + '.retry'}
                style={({ pressed }) => [styles.retry, pressed && mobileInteractionStyles.pressed]}>
                <Text style={styles.action}>{t('session.screen.retry')}</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
        {hasRows ? children : !loading && !failure ? <Text style={styles.empty}>{emptyText}</Text> : null}
      </ScrollView>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  panel: {
    backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth, flexShrink: 1, maxHeight: 220, overflow: 'hidden',
  },
  rows: { gap: spacing.xs, padding: spacing.sm },
  status: { flexDirection: 'row', gap: spacing.sm, minHeight: 44, alignItems: 'center', paddingLeft: spacing.sm },
  divider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  hint: { flex: 1, color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  empty: { padding: spacing.sm, color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  retry: { minWidth: 44, minHeight: 44, paddingHorizontal: spacing.sm, justifyContent: 'center', alignItems: 'center' },
  action: { color: colors.textPrimary, fontWeight: fontWeight.semibold, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
});
