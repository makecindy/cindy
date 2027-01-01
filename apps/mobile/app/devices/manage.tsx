import { ErrorNotice } from '@/components/ErrorNotice';
import { useIsFocused, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Linking, Pressable, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { Cloud } from 'lucide-react-native';
import { useAuth } from '@/auth/AuthContext';
import {
  buildCloudComputerUrl,
  cloudComputerActions,
  prefetchCloudComputerEntry,
  useCloudComputerEntry,
} from '@/device-link/cloudComputerEntry';
import { Text } from '@/components/AppText';
import { MainWindowActionButton, MainWindowEmptyState } from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { toDeviceListItems } from '@/device-link/devices';
import { deviceDisplayName } from '@/device-link/deviceName';
import type { DeviceView } from '@cindy/device-link';
import { useAppNotRunningDevices } from '@/device-link/appNotRunningDevicesStore';
import { useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { useDeviceManagement } from '@/device-link/useDeviceManagement';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { useSlowDeviceIds } from '@/device-link/useSlowDeviceIds';
import { withSlowConnectionStatus } from '@/session/deviceManagementSections';
import { useDeviceLinkTargetsAvailability } from '@/device-link/deviceLinkStateStore';
import { useDeviceConnectionReadings } from '@/device-link/useDeviceConnectionReadings';
import { clearMobileWolTimeout } from '@/device-link/wolStore';
import { DeviceManagementList } from '@/device-link/DeviceManagementList';
import { DeviceManagementDialogs } from '@/device-link/DeviceManagementDialogs';
import { PeerUpdateConfirmModal } from '@/device-link/PeerUpdateConfirmModal';
import { useMultiDeviceLiveMonitoring } from '@/device-link/useDeviceLiveMonitoring';
import {
  isStalePeerUpdateTarget,
  type PeerUpdateConfirmTarget,
  type StartPeerUpdateResult,
} from '@/device-link/peerAppUpdateStore';
import {
  SimpleStackHeader,
  simpleScreenSafeAreaEdges,
} from '@/platform/chrome';
import { goBackGuarded } from '@/utils/backGuard';
import { useGuardedPush } from '@/utils/useGuardedPush';
import { useStableValue } from '@/utils/useStableValue';
import { useTheme, useThemedStyles, iconSize, iconStroke, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';

export default function DeviceManagementScreen() {
  const { accountGeneration } = useAuth();
  return <DeviceManagementContent key={accountGeneration} />;
}

function peerUpdateErrorMessage(
  result: Extract<StartPeerUpdateResult, { ok: false }>,
  deviceName: string,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  switch (result.code) {
    case 'PEER_APP_UPDATE_VERSION_CHANGED':
      return t('devices.management.peerUpdate.feedback.versionChanged', { name: deviceName });
    case 'PEER_APP_UPDATE_NO_UPDATE':
      return t('devices.management.peerUpdate.feedback.noUpdate', { name: deviceName });
    case 'PEER_APP_UPDATE_BUSY':
      return t('devices.management.peerUpdate.feedback.busy', { name: deviceName });
    default:
      return t('devices.management.peerUpdate.feedback.failed', { name: deviceName });
  }
}

function CloudComputerAction() {
  const { user, apiFetch } = useAuth();
  const focused = useIsFocused();
  const entry = useCloudComputerEntry({ user, apiFetch, active: focused });
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  if (!entry) return null;
  const actions = cloudComputerActions(entry);
  return (
    <View style={styles.cloudBar}>
      {actions.map((action) => (
        <Pressable
          accessibilityLabel={t('devices.management.' + action)}
          accessibilityRole="button"
          key={action}
          onPress={() => {
            void Linking.openURL(buildCloudComputerUrl(entry, action)).catch(() => {});
          }}
          style={({ pressed }) => [styles.cloudButton, pressed && mobileInteractionStyles.pressed]}
          testID={action === entry.action ? 'deviceManagement.cloudComputer' : 'deviceManagement.addCloudComputer'}
        >
          <Cloud color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.regular} />
          <Text numberOfLines={1} style={styles.cloudButtonLabel}>
            {t('devices.management.' + action)}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

function DeviceManagementContent() {
  const { user, apiFetch } = useAuth();
  const focused = useIsFocused();
  const manager = useDeviceManagement(apiFetch, focused, 'management');
  const { getDeviceConnections, getPresenceAvailability, isDeviceConnectionSlow } = useDeviceLinkActions();
  const revoked = useRevokedDevices();
  const appNotRunningDeviceIds = useAppNotRunningDevices();
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const guardedPush = useGuardedPush();
  const listedIds = useMemo(() => manager.devices.map(device => device.deviceId), [manager.devices]);
  const slowIds = useSlowDeviceIds(listedIds, isDeviceConnectionSlow);
  const rows = withSlowConnectionStatus(toDeviceListItems(manager.devices, Date.now(), revoked), slowIds, t('deviceLink.slow.title'));
  const onlineIds = useStableValue(
    rows.filter(row => row.device.online).map(row => row.device.deviceId),
    (previous, next) => previous.length === next.length && previous.every((id, index) => id === next[index]),
  );
  const connections = useDeviceConnectionReadings(focused, onlineIds, getDeviceConnections);
  const monitoring = useMultiDeviceLiveMonitoring(rows, focused, manager.loaded);
  const waitingWakeIds = useStableValue(
    rows
      .filter((row) => {
        const phase = monitoring.wolTargets.get(row.device.deviceId)?.phase;
        return !row.device.online && (phase === 'waking' || phase === 'waiting');
      })
      .map((row) => row.device.deviceId),
    (previous, next) => previous.length === next.length && previous.every((id, index) => id === next[index]),
  );
  const wakeTargetsAvailability = useDeviceLinkTargetsAvailability(waitingWakeIds);

  const [updateTarget, setUpdateTarget] = useState<PeerUpdateConfirmTarget | null>(null);
  const [updateSubmitting, setUpdateSubmitting] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [backgroundNotice, setBackgroundNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const presenceWakeRefreshRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    setBackgroundNotice(null);
    clearMobileWolTimeout();
    void prefetchCloudComputerEntry(apiFetch, user);
    const freshDevices = await manager.refresh();
    const freshRows = freshDevices ? toDeviceListItems(freshDevices, Date.now(), revoked) : undefined;
    await monitoring.refreshLive(freshRows);
  }, [apiFetch, manager, monitoring, revoked, user]);

  useEffect(() => {
    if (!focused || waitingWakeIds.length === 0) {
      presenceWakeRefreshRef.current = null;
      return;
    }
    const onlineReady = waitingWakeIds.filter((id) => getPresenceAvailability?.(id) === true);
    if (onlineReady.length === 0) return;
    const key = `${wakeTargetsAvailability.availabilityKey}:${onlineReady.join(',')}`;
    if (presenceWakeRefreshRef.current === key) return;
    presenceWakeRefreshRef.current = key;
    void refresh();
  }, [
    focused,
    getPresenceAvailability,
    refresh,
    waitingWakeIds,
    wakeTargetsAvailability.availabilityKey,
  ]);

  const wolTimeoutNotice = useMemo(() => {
    for (const row of rows) {
      if (!row.device.online && monitoring.wolTargets.get(row.device.deviceId)?.timedOut) {
        const name = deviceDisplayName(row.device.deviceId, row.device.name, manager.devices);
        return t('devices.management.wol.feedback.timeout', { name });
      }
    }
    return null;
  }, [manager.devices, monitoring.wolTargets, rows, t]);
  const activeNotice = backgroundNotice ?? wolTimeoutNotice;

  const onRequestPeerUpdate = useCallback((target: PeerUpdateConfirmTarget) => {
    setUpdateError(null);
    setBackgroundNotice(null);
    setUpdateTarget(target);
  }, []);

  const onRequestWolWake = useCallback(async (device: DeviceView, proxyDeviceIds: readonly string[]) => {
    setBackgroundNotice(null);
    const name = deviceDisplayName(device.deviceId, device.name, manager.devices);
    const result = await monitoring.wakeOfflineDevice(device.deviceId, proxyDeviceIds);
    if (!mountedRef.current) return;
    if (result.ok) {
      if (result.alreadyOnline) {
        setBackgroundNotice(t('devices.management.wol.feedback.alreadyOnline', { name }));
        void refresh();
      }
      return;
    }
    switch (result.errorCode) {
      case 'WOL_PROXY_UPDATE_REQUIRED':
        setBackgroundNotice(t('devices.management.wol.feedback.proxyUpdateRequired'));
        break;
      case 'WOL_RATE_LIMITED':
        setBackgroundNotice(t('devices.management.wol.feedback.rateLimited'));
        break;
      case 'WOL_LAN_MISMATCH':
        setBackgroundNotice(t('devices.management.wol.feedback.noLanProxy'));
        break;
      default:
        setBackgroundNotice(t('devices.management.wol.feedback.failed', { name }));
        break;
    }
  }, [manager.devices, monitoring, refresh, t]);

  const onConfirmPeerUpdate = useCallback(async () => {
    if (!updateTarget || updateSubmitting) return;
    const target = updateTarget;
    setUpdateSubmitting(true);
    setUpdateError(null);
    try {
      const result = await monitoring.startUpdate(
        target.deviceId,
        target.targetVersion,
        target.currentVersion,
        () => {
          setBackgroundNotice(
            t('devices.management.peerUpdate.feedback.failed', { name: target.deviceName }),
          );
        },
      );
      if (result.ok) {
        setUpdateTarget(null);
      } else if (isStalePeerUpdateTarget(result)) {
        setUpdateTarget(null);
        setBackgroundNotice(peerUpdateErrorMessage(result, target.deviceName, t));
      } else {
        setUpdateError(peerUpdateErrorMessage(result, target.deviceName, t));
      }
    } finally {
      setUpdateSubmitting(false);
    }
  }, [monitoring, t, updateSubmitting, updateTarget]);

  const initialLoading = manager.loading && rows.length === 0;
  return (
    <SafeAreaView
      edges={simpleScreenSafeAreaEdges()}
      style={styles.screen}
      testID="deviceManagement.screen"
    >
      <SimpleStackHeader
        title={t('devices.management.title')}
        backTestID="deviceManagement.back"
        onBack={() => goBackGuarded(router)}
      />
      <CloudComputerAction />
      {manager.error ? (
        <ErrorNotice accessibilityRole="alert" style={styles.errorBlock} message={manager.error}>
          <MainWindowActionButton
            action={{
              busy: manager.loading,
              label: t('devices.management.retry'),
              onPress: manager.refresh,
              testID: 'deviceManagement.retry',
            }}
            style={styles.retryButton}
          />
        </ErrorNotice>
      ) : null}
      {activeNotice ? (
        <ErrorNotice
          accessibilityRole="alert"
          style={styles.errorBlock}
          message={activeNotice}
        />
      ) : null}
      {initialLoading ? (
        <ActivityIndicator color={colors.textSecondary} style={styles.loading} />
      ) : null}
      {!manager.loading && !manager.error && rows.length === 0 ? (
        <MainWindowEmptyState
          title={t('devices.presentation.deviceList.emptyTitle')}
          copy={t('devices.presentation.deviceList.emptyCopy')}
          style={styles.empty}
        />
      ) : null}
      <DeviceManagementList
        rows={rows}
        connections={connections}
        appNotRunningDeviceIds={appNotRunningDeviceIds}
        busy={manager.loading || manager.renameSaving || manager.deleteSaving}
        liveStatuses={monitoring.statuses}
        remoteDesktopSessions={monitoring.remoteDesktopSessions}
        peerUpdates={monitoring.updates}
        onRequestPeerUpdate={onRequestPeerUpdate}
        peerUpdateSubmittingDeviceId={updateSubmitting ? updateTarget?.deviceId ?? null : null}
        wolTargets={monitoring.wolTargets}
        onRequestWolWake={(device, proxyIds) => void onRequestWolWake(device, proxyIds)}
        onOpen={(device) =>
          guardedPush({
            pathname: '/devices/manage/[deviceId]',
            params: { deviceId: device.deviceId },
          })
        }
        onRename={manager.openRename}
        onDelete={manager.openDelete}
        onRefresh={refresh}
      />
      <DeviceManagementDialogs manager={manager} />
      <PeerUpdateConfirmModal
        error={updateError}
        onCancel={() => {
          if (!updateSubmitting) {
            setUpdateTarget(null);
            setUpdateError(null);
          }
        }}
        onConfirm={() => void onConfirmPeerUpdate()}
        submitting={updateSubmitting}
        target={updateTarget}
      />
    </SafeAreaView>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  screen: { backgroundColor: colors.surface, flex: 1 },
  cloudBar: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.xs,
  },
  cloudButton: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: spacing.lg,
  },
  cloudButtonLabel: {
    color: colors.textPrimary,
    fontSize: typeScale.bodySmall,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.bodySmall,
  },
  errorBlock: { marginHorizontal: spacing.lg, marginBottom: spacing.md },
  errorText: { color: colors.errorText, fontSize: typeScale.footnote, fontWeight: fontWeight.regular, lineHeight: lineHeight.caption },
  retryButton: { alignSelf: 'flex-start' },
  loading: { paddingVertical: spacing.lg },
  empty: { margin: spacing.lg, padding: spacing.lg },
});
