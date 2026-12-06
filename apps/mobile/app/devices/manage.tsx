import { ErrorNotice } from '@/components/ErrorNotice';
import { useIsFocused, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, AppState, Linking, Pressable, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { Cloud } from 'lucide-react-native';
import { useAuth } from '@/auth/AuthContext';
import { cloudComputerEntry } from '@cindy/maker-shared/device-list';
import { APP_SCHEME, getActiveMobileSessionRealm, getMobileEndpointForRealm } from '@/config/env';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { Text } from '@/components/AppText';
import { MainWindowActionButton, MainWindowEmptyState } from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { toDeviceListItems } from '@/device-link/devices';
import { deviceDisplayName } from '@/device-link/deviceName';
import type { DeviceView } from '@cindy/device-link';
import { useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { useDeviceManagement } from '@/device-link/useDeviceManagement';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { useDeviceConnectionReadings } from '@/device-link/useDeviceConnectionReadings';
import { DeviceManagementList } from '@/device-link/DeviceManagementList';
import { DeviceManagementDialogs } from '@/device-link/DeviceManagementDialogs';
import { PeerUpdateConfirmModal } from '@/device-link/PeerUpdateConfirmModal';
import { MobileMonitorWall } from '@/remote-desktop/MobileMonitorWall';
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
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const realm = getActiveMobileSessionRealm();
  const member = user?.membershipKind === 'org' ? user.id : undefined;
  const org = user?.orgId;
  const [foreground, setForeground] = useState(AppState.currentState !== 'background');
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => setForeground(state === 'active'));
    return () => subscription.remove();
  }, []);
  const [entry, setEntry] = useState<ReturnType<typeof cloudComputerEntry>>(null);
  useEffect(() => {
    setEntry(null);
    if (!focused || !foreground || !member || !org) return;
    const owner = getMobileAuthOwner();
    const controller = new AbortController();
    const check = () => {
      if (controller.signal.aborted || !isMobileAuthOwnerCurrent(owner) || getActiveMobileSessionRealm() !== realm) throw new Error('OWNER_CHANGED');
    };
    void (async () => {
      const baseUrl = getMobileEndpointForRealm(realm, 'modelAccessApiBaseUrl');
      if (!baseUrl) return;
      const value = await apiFetch<unknown>('/api/model-access/personal/cloud-computer/entry', {
        baseUrl, timeoutMs: 5000, signal: controller.signal, redirect: 'error', cache: 'no-store', assertCurrent: check,
      });
      check();
      setEntry(cloudComputerEntry(value, member, org));
    })().catch(() => {});
    return () => controller.abort();
  }, [apiFetch, focused, foreground, member, org, realm]);
  if (!focused || !foreground || !entry) return null;
  const actions = 'canAdd' in entry && entry.canAdd ? [entry.action, 'addCloud' as const] : [entry.action];
  return (
    <View style={styles.cloudBar}>
      {actions.map((action) => (
        <Pressable
          accessibilityLabel={t('devices.management.' + action)}
          accessibilityRole="button"
          key={action}
          onPress={() => {
            const url = new URL(entry.url);
            url.searchParams.set('app', APP_SCHEME);
            if (action === 'addCloud') url.searchParams.set('add', '1');
            void Linking.openURL(url.href).catch(() => setEntry(null));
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
  const { apiFetch } = useAuth();
  const focused = useIsFocused();
  const manager = useDeviceManagement(apiFetch, focused, 'management');
  const { getDeviceConnections } = useDeviceLink();
  const revoked = useRevokedDevices();
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const guardedPush = useGuardedPush();
  const rows = toDeviceListItems(manager.devices, Date.now(), revoked);
  const onlineIds = useStableValue(
    rows.filter(row => row.device.online).map(row => row.device.deviceId),
    (previous, next) => previous.length === next.length && previous.every((id, index) => id === next[index]),
  );
  const connections = useDeviceConnectionReadings(focused, onlineIds, getDeviceConnections);
  const monitoring = useMultiDeviceLiveMonitoring(rows, focused, manager.loaded);

  const [viewMode, setViewMode] = useState<'list' | 'wall'>('list');
  const [updateTarget, setUpdateTarget] = useState<PeerUpdateConfirmTarget | null>(null);
  const [updateSubmitting, setUpdateSubmitting] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [backgroundNotice, setBackgroundNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const freshDevices = await manager.refresh();
    const freshRows = freshDevices ? toDeviceListItems(freshDevices, Date.now(), revoked) : undefined;
    await monitoring.refreshLive(freshRows);
  }, [manager, monitoring, revoked]);

  const onRequestPeerUpdate = useCallback((target: PeerUpdateConfirmTarget) => {
    setUpdateError(null);
    setBackgroundNotice(null);
    setUpdateTarget(target);
  }, []);

  const onRequestWolWake = useCallback(async (device: DeviceView, proxyDeviceIds: readonly string[]) => {
    setBackgroundNotice(null);
    const name = deviceDisplayName(device.deviceId, device.name, manager.devices);
    const result = await monitoring.wakeOfflineDevice(device.deviceId, proxyDeviceIds);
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
        // 确认框里的版本已过期,原样重试必然再失败:关掉它,让用户点新版本胶囊重新确认。
        setUpdateTarget(null);
        setBackgroundNotice(peerUpdateErrorMessage(result, target.deviceName, t));
      } else {
        setUpdateError(peerUpdateErrorMessage(result, target.deviceName, t));
      }
    } finally {
      setUpdateSubmitting(false);
    }
  }, [monitoring, t, updateSubmitting, updateTarget]);

  // 首次加载才显示整页转圈;已有列表时刷新由下拉控件自己表示。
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
      <View style={styles.modeSwitchRow} testID="deviceManagement.viewModeSwitch">
        <Pressable
          accessibilityRole="tab"
          accessibilityState={{ selected: viewMode === 'list' }}
          onPress={() => setViewMode('list')}
          style={({ pressed }) => [
            styles.modeTab,
            viewMode === 'list' && styles.modeTabActive,
            pressed && mobileInteractionStyles.pressed,
          ]}
          testID="deviceManagement.viewMode.list"
        >
          <Text
            numberOfLines={1}
            style={[styles.modeTabLabel, viewMode === 'list' && styles.modeTabLabelActive]}
          >
            {t('devices.management.viewMode.list')}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="tab"
          accessibilityState={{ selected: viewMode === 'wall' }}
          onPress={() => setViewMode('wall')}
          style={({ pressed }) => [
            styles.modeTab,
            viewMode === 'wall' && styles.modeTabActive,
            pressed && mobileInteractionStyles.pressed,
          ]}
          testID="deviceManagement.viewMode.wall"
        >
          <Text
            numberOfLines={1}
            style={[styles.modeTabLabel, viewMode === 'wall' && styles.modeTabLabelActive]}
          >
            {t('devices.management.viewMode.wall')}
          </Text>
        </Pressable>
      </View>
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
      {backgroundNotice ? (
        <ErrorNotice
          accessibilityRole="alert"
          style={styles.errorBlock}
          message={backgroundNotice}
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
      {viewMode === 'wall' ? (
        <MobileMonitorWall
          rows={rows}
          active={focused && viewMode === 'wall'}
          onRefreshList={refresh}
          onOpenDesktop={(deviceId, deviceName) =>
            guardedPush({
              pathname: '/devices/desktop/[deviceId]',
              params: { deviceId, deviceName },
            })
          }
        />
      ) : (
        <DeviceManagementList
          rows={rows}
          connections={connections}
          busy={manager.loading || manager.renameSaving || manager.deleteSaving}
          liveStatuses={monitoring.statuses}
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
      )}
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
  modeSwitchRow: {
    flexDirection: 'row',
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    padding: spacing.xs,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
  },
  modeTab: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 36,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.md,
  },
  modeTabActive: {
    backgroundColor: colors.cta,
  },
  modeTabLabel: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  modeTabLabelActive: {
    color: colors.ctaText,
  },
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
  // 报错说明:13/18 errorText(黑白系)。
  errorText: { color: colors.errorText, fontSize: typeScale.footnote, fontWeight: fontWeight.regular, lineHeight: lineHeight.caption },
  retryButton: { alignSelf: 'flex-start' },
  loading: { paddingVertical: spacing.lg },
  empty: { margin: spacing.lg, padding: spacing.lg },
});
