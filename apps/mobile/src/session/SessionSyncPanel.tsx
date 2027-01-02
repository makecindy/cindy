import type { ComponentType, ReactNode } from 'react';
import { ActivityIndicator, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { RefreshCw } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';

type SyncButtonProps = {
  accessibilityLabel: string;
  children: ReactNode;
  disabled: boolean;
  hitSlop: number;
  onPress: () => void;
  style: StyleProp<ViewStyle>;
  testID: string;
};

export function SessionSyncPanel({
  ActionButton,
  loading,
  onSync,
  topInset,
}: {
  ActionButton: ComponentType<SyncButtonProps>;
  loading: boolean;
  onSync?: () => void;
  topInset: number;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  return (
    <View style={[styles.sessionSyncPlaceholder, { paddingTop: topInset + spacing.lg }]} testID="session.unsyncedState">
      <View style={styles.sessionSyncRow}>
        <Text style={styles.sessionSyncTitle}>{loading ? t('session.screen.syncingSession') : t('session.screen.awaitingSync')}</Text>
        {onSync ? (
          <ActionButton
            accessibilityLabel={t('session.screen.resync')}
            disabled={loading}
            hitSlop={7}
            onPress={onSync}
            style={styles.sessionSyncButton}
            testID="session.unsyncedSyncButton"
          >
            {loading ? (
              <ActivityIndicator color={colors.textSecondary} size="small" />
            ) : (
              <RefreshCw color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
            )}
          </ActionButton>
        ) : null}
      </View>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  sessionSyncPlaceholder: {
    flex: 1,
    justifyContent: 'flex-start',
    paddingHorizontal: spacing.lg,
  },
  sessionSyncRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  sessionSyncTitle: {
    alignSelf: 'center',
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
  },
  sessionSyncButton: {
    alignItems: 'center',
    borderColor: colors.borderStrong,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
    height: 30,
    width: 30,
  },
});
