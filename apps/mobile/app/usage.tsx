import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Stack, useIsFocused, useRouter } from 'expo-router';
import { AppState, Platform, RefreshControl, ScrollView, StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import {
  AllComputersUsageDashboard,
  UsageDashboard,
  useUsageWidgetStore,
} from '@/widgets/UsageDashboard';
import { buildAllComputersUsageView } from '@/widgets/allComputersUsage';
import {
  automaticUsageState,
  refreshAllUsageWidgetComputers,
  usageWidgetsSupported,
} from '@/widgets/usageWidgetSync';
import { UsageWidgetGuide } from '@/widgets/UsageWidgetGuide';
import { MainWindowEmptyState, MainWindowOptionButton } from '@/components/MobilePrimitives';
import { SimpleStackHeader, simpleScrollInsetProps, simpleScrollScreenSafeAreaEdges } from '@/platform/chrome';
import { useTheme } from '@/theme';
import { spacing } from '@/theme/tokens';
import { goBackGuarded } from '@/utils/backGuard';

const ALL_SCOPE = 'all';

export default function UsageScreen() {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const router = useRouter();
  const screenFocused = useIsFocused();
  const { isAuthenticated, accountGeneration, user } = useAuth();
  const { invoke, readDeviceList, status } = useDeviceLink();
  const userId = user?.id ?? null;
  const store = useUsageWidgetStore();
  const [selectedScope, setSelectedScope] = useState<string>(ALL_SCOPE);
  const [refreshing, setRefreshing] = useState(false);
  const [appActive, setAppActive] = useState(() => AppState.currentState === 'active');

  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);
  const latestRef = useRef({
    invoke,
    readDeviceList,
    accountGeneration,
    userId,
    isAuthenticated,
    status,
    screenFocused,
    appActive,
  });
  latestRef.current = {
    invoke,
    readDeviceList,
    accountGeneration,
    userId,
    isAuthenticated,
    status,
    screenFocused,
    appActive,
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    setAppActive(AppState.currentState === 'active');
    const subscription = AppState.addEventListener('change', (nextState) => {
      setAppActive(nextState === 'active');
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    setSelectedScope(ALL_SCOPE);
  }, [accountGeneration, userId]);

  const runRefresh = useCallback(async (showSpinner: boolean) => {
    const current = latestRef.current;
    if (
      Platform.OS === 'web'
      || !current.isAuthenticated
      || !current.userId
      || current.status !== 'online'
      || !current.screenFocused
      || !current.appActive
    ) {
      return;
    }
    const generation = current.accountGeneration;
    const seq = ++refreshSeqRef.current;
    if (showSpinner) setRefreshing(true);
    try {
      await refreshAllUsageWidgetComputers(
        latestRef,
        generation,
        () => mountedRef.current && seq === refreshSeqRef.current,
      );
    } catch {
      // Keep cached snapshots; each device's stale notice reflects its reading age.
    } finally {
      if (showSpinner && mountedRef.current && seq === refreshSeqRef.current) {
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    if (
      Platform.OS === 'web'
      || !isAuthenticated
      || !userId
      || status !== 'online'
      || !screenFocused
      || !appActive
    ) {
      return;
    }
    void runRefresh(false);
    return () => {
      refreshSeqRef.current += 1;
      setRefreshing(false);
    };
  }, [isAuthenticated, accountGeneration, userId, status, screenFocused, appActive, runRefresh]);

  const handlePullRefresh = useCallback(() => {
    void runRefresh(true);
  }, [runRefresh]);

  const computers = store?.computers ?? [];
  const showScopeSwitcher = computers.length >= 2;
  const effectiveScope = showScopeSwitcher
    && selectedScope !== ALL_SCOPE
    && computers.some(computer => computer.id === selectedScope)
    ? selectedScope
    : ALL_SCOPE;

  const allView = useMemo(() => buildAllComputersUsageView(store), [store]);

  const autoState = automaticUsageState(store, isAuthenticated ? userId ?? undefined : undefined);
  const singleEntry = (() => {
    if (!showScopeSwitcher) {
      const onlyComputer = computers[0];
      const onlyState = onlyComputer ? (store?.states[onlyComputer.id] ?? null) : null;
      if (onlyState) {
        return {
          state: onlyState,
          name: onlyComputer?.name ?? (onlyState.kind === 'snapshot' ? onlyState.deviceName : undefined),
        };
      }
      if (autoState) {
        const autoComputer = store?.autoDeviceId
          ? computers.find(computer => computer.id === store.autoDeviceId)
          : undefined;
        return {
          state: autoState,
          name: autoComputer?.name ?? (autoState.kind === 'snapshot' ? autoState.deviceName : undefined),
        };
      }
      return { state: null, name: onlyComputer?.name };
    }
    const selectedComputer = computers.find(computer => computer.id === effectiveScope);
    const selectedState = store?.states[effectiveScope] ?? null;
    return {
      state: selectedState,
      name: selectedComputer?.name ?? (selectedState?.kind === 'snapshot' ? selectedState.deviceName : undefined),
    };
  })();
  const singleState = singleEntry.state;
  const singleName = singleEntry.name;

  const title = t('devices.usageTitle');
  const iosVersion = Platform.OS === 'ios' ? Number.parseInt(String(Platform.Version), 10) : 0;
  const canShowWidgetGuide = usageWidgetsSupported && (iosVersion >= 17 || Platform.OS === 'android');
  const [guideVisible, setGuideVisible] = useState(false);
  const instructions = Platform.OS === 'ios'
    ? t('devices.widgetGuideIOS', { picker: iosVersion >= 18 ? t('devices.widgetGuidePicker') : '+' })
    : t('devices.widgetGuideAndroid');
  const widgetAction = canShowWidgetGuide ? {
    label: t('devices.widgetGuideAction'), onPress: () => setGuideVisible(true), testID: 'usage.widgetGuide',
  } : undefined;

  const renderBody = () => {
    if (showScopeSwitcher && effectiveScope === ALL_SCOPE) {
      if (allView.snapshotCount > 0) {
        return <AllComputersUsageDashboard view={allView} />;
      }
      if (allView.outdatedDevices.length > 0 && allView.waitingDevices.length === 0) {
        return (
          <MainWindowEmptyState
            testID="usage.updateDesktop"
            title={t('devices.usageUpdateDesktopTitle')}
            copy={t('devices.usageUpdateDesktopCopy')}
          />
        );
      }
      return (
        <MainWindowEmptyState
          testID="usage.waiting"
          title={t('devices.usageWaitingTitle')}
          copy={t('devices.usageWaitingCopy')}
        />
      );
    }
    if (singleState?.kind === 'snapshot') {
      return <UsageDashboard snapshot={singleState.snapshot} name={singleName} />;
    }
    if (singleState?.kind === 'update-desktop') {
      return (
        <MainWindowEmptyState
          testID="usage.updateDesktop"
          title={t('devices.usageUpdateDesktopTitle')}
          copy={t('devices.usageUpdateDesktopCopy')}
        />
      );
    }
    return (
      <MainWindowEmptyState
        testID="usage.waiting"
        title={t('devices.usageWaitingTitle')}
        copy={t('devices.usageWaitingCopy')}
      />
    );
  };

  return (
    <SafeAreaView edges={simpleScrollScreenSafeAreaEdges()} style={{ flex: 1, backgroundColor: colors.surface }}>
      <SimpleStackHeader scrollEdge title={title} onBack={() => goBackGuarded(router)}
        action={Platform.OS === 'android' ? widgetAction : undefined}
        rightToolbar={Platform.OS === 'ios' && widgetAction ? (
          <Stack.Toolbar placement="right">
            <Stack.Toolbar.Button onPress={widgetAction.onPress} accessibilityLabel={widgetAction.label}>
              {widgetAction.label}
            </Stack.Toolbar.Button>
          </Stack.Toolbar>
        ) : undefined} />
      <ScrollView
        {...simpleScrollInsetProps}
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={handlePullRefresh}
            tintColor={colors.textSecondary}
          />
        }
      >
        {showScopeSwitcher && (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            accessibilityRole="tablist"
            style={styles.switcherScroll}
            contentContainerStyle={styles.switcherRow}
            testID="usage.scopeSwitcher"
          >
            <MainWindowOptionButton
              accessibilityRole="tab"
              density="compact"
              label={t('devices.usageAllComputers')}
              selected={effectiveScope === ALL_SCOPE}
              onPress={() => setSelectedScope(ALL_SCOPE)}
              testID="usage.scope.all"
            />
            {computers.map(computer => (
              <MainWindowOptionButton
                key={computer.id}
                accessibilityRole="tab"
                density="compact"
                label={computer.name}
                selected={effectiveScope === computer.id}
                onPress={() => setSelectedScope(computer.id)}
                testID={`usage.scope.${computer.id}`}
              />
            ))}
          </ScrollView>
        )}
        {renderBody()}
      </ScrollView>
      {canShowWidgetGuide && <UsageWidgetGuide visible={guideVisible} instructions={instructions}
        lockScreenHint={Platform.OS === 'ios' ? t('devices.widgetGuideLockIOS') : undefined} onClose={() => setGuideVisible(false)} />}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  content: {
    padding: spacing.lg,
    gap: spacing.lg,
  },
  switcherScroll: {
    marginHorizontal: -spacing.lg,
    marginVertical: -spacing.xs,
  },
  switcherRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
  },
});
