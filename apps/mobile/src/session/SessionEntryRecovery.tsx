import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Stack, useRouter } from 'expo-router';
import { ActivityIndicator, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView, type Edge } from 'react-native-safe-area-context';
import { MainWindowActionButton, MainWindowEmptyState } from '@/components/MobilePrimitives';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { spacing } from '@/theme/tokens';
import { goBackGuarded } from '@/utils/backGuard';

const EMPTY_ENTRY_HEADER_OPTIONS = {
  title: '',
  headerTitle: '',
  headerRight: undefined,
} as const;

export function SessionEntryStatus({ title, copy, loading, resetHeader = false, onBack, edges, children }: {
  title: string; copy: string; loading?: boolean; resetHeader?: boolean; onBack?: () => void; edges?: readonly Edge[]; children?: ReactNode;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const StackScreen = resetHeader ? Stack?.Screen : undefined;
  return (
    <SafeAreaView edges={edges} style={styles.root}>
      {StackScreen ? <StackScreen options={EMPTY_ENTRY_HEADER_OPTIONS} /> : null}
      <ScrollView contentContainerStyle={styles.content}>
        <MainWindowEmptyState title={title} copy={copy} centered style={styles.card} testID="session.entryStatus">
          {loading ? <ActivityIndicator color={colors.textSecondary} /> : null}
          <View style={styles.actions}>
            {children}
            <MainWindowActionButton action={{
              label: t('session.entry.back'), testID: 'session.entryBack',
              onPress: () => (onBack ? onBack() : goBackGuarded(router)),
            }} numberOfLines={0} />
          </View>
        </MainWindowEmptyState>
      </ScrollView>
    </SafeAreaView>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.surface },
  content: { flexGrow: 1, justifyContent: 'center', padding: spacing.xl },
  card: { backgroundColor: colors.surfaceElevated, padding: spacing.xl },
  actions: { gap: spacing.sm, marginTop: spacing.md },
});
