import { ActivityIndicator, ScrollView, StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useIsFocused, useLocalSearchParams, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/auth/AuthContext';
import { ErrorNotice } from '@/components/ErrorNotice';
import { MainWindowEmptyState } from '@/components/MobilePrimitives';
import { useDeviceProviders } from '@/device-link/useDeviceProviders';
import {
  SimpleStackHeader,
  simpleScrollInsetProps,
  simpleScrollScreenSafeAreaEdges,
} from '@/platform/chrome/SimpleStackHeader';
import { ActionInfoRow, SettingsGroup } from '@/session/SettingsGroupRows';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { spacing } from '@/theme/tokens';
import { goBackGuarded } from '@/utils/backGuard';
import { useGuardedPush } from '@/utils/useGuardedPush';

import { shareableProviderOptions } from './providerShareManagementPresentation';
import { useDevicePluginEngines } from './useDevicePluginEngines';

export default function ProviderSharePickScreen() {
  const { accountGeneration } = useAuth();
  const { deviceId, deviceName } = useLocalSearchParams<{ deviceId: string; deviceName?: string }>();
  return (
    <ProviderSharePickContent key={`${accountGeneration}:${deviceId}`} deviceId={deviceId} deviceName={deviceName ?? ''} />
  );
}

function ProviderSharePickContent({ deviceId, deviceName }: { deviceId: string; deviceName: string }) {
  const router = useRouter();
  const push = useGuardedPush();
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const focused = useIsFocused();
  const catalog = useDeviceProviders(deviceId, focused);
  const pluginCatalog = useDevicePluginEngines(deviceId, focused);
  const providers = shareableProviderOptions(
    catalog.ready ? catalog.providers : [],
    pluginCatalog.ready ? pluginCatalog.engines : [],
  );
  const settling = (!catalog.ready && !catalog.error) || (!pluginCatalog.ready && !pluginCatalog.error);
  const showError = providers.length === 0 && !settling && (catalog.error !== null || pluginCatalog.error !== null);
  const showLoading = providers.length === 0 && settling;
  const showEmpty = providers.length === 0 && catalog.ready && pluginCatalog.ready;

  return (
    <SafeAreaView edges={simpleScrollScreenSafeAreaEdges()} style={styles.screen} testID="providerSharePick.screen">
      <SimpleStackHeader
        scrollEdge
        title={t('providerShare.manage.pick.title')}
        backTestID="providerSharePick.back"
        onBack={() => goBackGuarded(router)}
      />
      <ScrollView {...simpleScrollInsetProps} contentContainerStyle={styles.content}>
        {showError ? (
          <ErrorNotice accessibilityRole="alert" message={t('providerShare.manage.loadFailed')} />
        ) : null}
        {showLoading ? (
          <ActivityIndicator color={colors.textSecondary} style={styles.loading} />
        ) : null}
        {showEmpty ? (
          <MainWindowEmptyState
            copy={t('providerShare.manage.pick.footer')}
            testID="providerSharePick.empty"
            title={t('providerShare.manage.pick.empty')}
          />
        ) : null}
        {providers.length > 0 ? (
          <SettingsGroup footer={t('providerShare.manage.pick.footer')} testID="providerSharePick.list">
            {providers.map((provider) => (
              <ActionInfoRow
                key={provider.id}
                accessibilityLabel={provider.name}
                label={provider.name}
                onPress={() => push({
                  pathname: '/provider-shares/detail',
                  params: { deviceId, deviceName, providerId: provider.id, label: provider.name },
                })}
                testID={`providerSharePick.provider.${provider.id}`}
              />
            ))}
          </SettingsGroup>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  screen: { backgroundColor: colors.surface, flex: 1 },
  content: { gap: spacing.lg, padding: spacing.lg },
  loading: { paddingVertical: spacing.lg },
});
