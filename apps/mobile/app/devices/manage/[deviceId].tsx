import { ErrorNotice } from '@/components/ErrorNotice';
import { REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION } from '@cindy/device-link';
import { useIsFocused, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import {
  Battery,
  Cloud,
  Laptop,
  Layers,
  Monitor,
  Plug,
  Server,
} from 'lucide-react-native';
import { useAuth } from '@/auth/AuthContext';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import {
  DeviceAppVersionRow,
  DeviceLiveStatusSection,
  DevicePeerUpdateBanner,
} from '@/device-link/DeviceLiveStatusCard';
import { DeviceInformationNativeList } from '@/device-link/DeviceInformationNativeList';
import { DeviceManagementDialogs } from '@/device-link/DeviceManagementDialogs';
import { platformLabel, toDeviceListItem } from '@/device-link/devices';
import {
  formatIdleStatus,
  formatPowerStatus,
  resolveLiveDeviceBusy,
} from '@/device-link/machineStatusPresentation';
import { PeerUpdateConfirmModal } from '@/device-link/PeerUpdateConfirmModal';
import { useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { useDeviceManagement } from '@/device-link/useDeviceManagement';
import { useSingleDeviceLiveMonitoring } from '@/device-link/useDeviceLiveMonitoring';
import {
  isStalePeerUpdateTarget,
  type PeerUpdateConfirmTarget,
  type StartPeerUpdateResult,
} from '@/device-link/peerAppUpdateStore';
import { ActionInfoRow, SettingsGroup, useSettingsRowStyles } from '@/session/SettingsGroupRows';
import { useRemoteCompanionQuery } from '@/session/useRemoteCompanionQuery';
import {
  SimpleStackHeader,
  simpleScreenSafeAreaEdges,
} from '@/platform/chrome';
import { goBackGuarded } from '@/utils/backGuard';
import { useGuardedPush } from '@/utils/useGuardedPush';
import { useTheme, useThemedStyles, iconSize, iconStroke, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';

type TelegramCapability = {
  result?: { value?: { officialTelegram?: {
    status: string;
    bindingState: string;
    available: boolean;
    managementLabel: string;
  } } };
};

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

function DevicePlatformGlyph({
  deviceId,
  name,
  platform,
  modelLabel,
  color,
}: {
  deviceId: string;
  name: string;
  platform?: string | null;
  modelLabel?: string | null;
  color: string;
}) {
  if (deviceId.startsWith('cloud-device-')) {
    return <Cloud color={color} size={iconSize.xxl} strokeWidth={iconStroke.regular} />;
  }
  const normalizedPlatform = platform?.toLowerCase() ?? '';
  const hint = `${modelLabel ?? ''} ${name}`.toLowerCase();
  if (normalizedPlatform === 'linux') {
    return <Server color={color} size={iconSize.xxl} strokeWidth={iconStroke.regular} />;
  }
  if (
    normalizedPlatform === 'darwin'
    && (hint.includes('macbook') || hint.includes('book') || hint.includes('air'))
    && !hint.includes('studio')
    && !hint.includes('mini')
    && !hint.includes('imac')
  ) {
    return <Laptop color={color} size={iconSize.xxl} strokeWidth={iconStroke.regular} />;
  }
  return <Monitor color={color} size={iconSize.xxl} strokeWidth={iconStroke.regular} />;
}

export default function DeviceInformationScreen() {
  const { accountGeneration } = useAuth();
  const { deviceId } = useLocalSearchParams<{ deviceId: string }>();
  return (
    <DeviceInformationContent
      key={`${accountGeneration}:${deviceId}`}
      deviceId={deviceId}
    />
  );
}

function DeviceInformationContent({ deviceId }: { deviceId: string }) {
  const { apiFetch } = useAuth();
  const focused = useIsFocused();
  const manager = useDeviceManagement(apiFetch, focused);
  const revoked = useRevokedDevices();
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const rowStyles = useSettingsRowStyles();
  const router = useRouter();
  const push = useGuardedPush();
  const back = useCallback(() => goBackGuarded(router), [router]);

  const device = manager.devices.find((item) => item.deviceId === deviceId);
  const presentation = device
    ? toDeviceListItem(device, Date.now(), revoked)
    : null;
  const canOpen = presentation?.canOpen === true;

  const monitoring = useSingleDeviceLiveMonitoring(device, canOpen, focused);
  const liveReady = monitoring.statusEligible && monitoring.statusEntry?.kind === 'ready';
  const liveStatus = monitoring.statusEntry?.kind === 'ready' ? monitoring.statusEntry.status : null;

  const channels = useRemoteCompanionQuery<TelegramCapability>(deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, [{
    client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [], locale: i18n.language },
    collectionId: 'teammates', actionId: 'management:settings', input: { v: 1, op: 'caps' },
  }], { enabled: canOpen });
  const officialTelegram = channels.online && !channels.error
    ? channels.value?.result?.value?.officialTelegram : undefined;

  const [pullRefreshing, setPullRefreshing] = useState(false);
  const pullSeqRef = useRef(0);
  const [updateTarget, setUpdateTarget] = useState<PeerUpdateConfirmTarget | null>(null);
  const [updateSubmitting, setUpdateSubmitting] = useState(false);
  const [updateModalError, setUpdateModalError] = useState<string | null>(null);
  const [updateFeedback, setUpdateFeedback] = useState<string | null>(null);

  // 先拉取最新设备列表,再按最新在线态和版本号探测实时状态与更新;
  // Android RefreshControl 与 iOS refreshable 共用同一等待周期,直到两步全部结束才收起转圈。
  const onNativeRefresh = useCallback(async () => {
    const freshDevices = await manager.refresh();
    if (freshDevices) {
      const freshDevice = freshDevices.find((item) => item.deviceId === deviceId);
      if (!freshDevice) return;
      const freshCanOpen = toDeviceListItem(freshDevice, Date.now(), revoked).canOpen === true;
      await monitoring.refreshAll(freshDevice, freshCanOpen);
      return;
    }
    await monitoring.refreshAll();
  }, [deviceId, manager, monitoring, revoked]);
  const onPullRefresh = useCallback(() => {
    const seq = ++pullSeqRef.current;
    setPullRefreshing(true);
    void onNativeRefresh().finally(() => {
      if (pullSeqRef.current === seq) setPullRefreshing(false);
    });
  }, [onNativeRefresh]);

  const onRequestUpdate = useCallback(() => {
    if (!device || monitoring.updateEntry?.kind !== 'available') return;
    const liveBusy = resolveLiveDeviceBusy(liveStatus, device.busy);
    setUpdateModalError(null);
    setUpdateFeedback(null);
    setUpdateTarget({
      deviceId: device.deviceId,
      deviceName: device.name,
      currentVersion: monitoring.updateEntry.currentVersion,
      targetVersion: monitoring.updateEntry.targetVersion,
      busy: monitoring.updateEntry.busy || liveBusy,
      platform: monitoring.updateEntry.platform ?? device.platform ?? undefined,
    });
  }, [device, liveStatus, monitoring.updateEntry]);

  const onConfirmUpdate = useCallback(async () => {
    if (!updateTarget || updateSubmitting) return;
    const target = updateTarget;
    setUpdateSubmitting(true);
    setUpdateModalError(null);
    try {
      const result = await monitoring.startUpdate(
        target.targetVersion,
        target.currentVersion,
        () => {
          setUpdateFeedback(
            t('devices.management.peerUpdate.feedback.failed', { name: target.deviceName }),
          );
        },
      );
      if (result.ok) {
        setUpdateTarget(null);
        setUpdateFeedback(
          t(
            result.state === 'relaunching'
              ? 'devices.management.peerUpdate.feedback.relaunching'
              : 'devices.management.peerUpdate.feedback.started',
            { name: target.deviceName, version: result.targetVersion },
          ),
        );
      } else if (isStalePeerUpdateTarget(result)) {
        // 确认框里的版本已过期,原样重试必然再失败:关掉它,让用户按刷新后的版本重新确认。
        setUpdateTarget(null);
        setUpdateFeedback(peerUpdateErrorMessage(result, target.deviceName, t));
      } else {
        setUpdateModalError(peerUpdateErrorMessage(result, target.deviceName, t));
      }
    } finally {
      setUpdateSubmitting(false);
    }
  }, [monitoring, t, updateSubmitting, updateTarget]);

  const unknown = t('devices.management.unknown');
  const isLiveBusy = resolveLiveDeviceBusy(liveStatus, presentation?.state === 'busy');
  const statusRingColor = !canOpen
    ? colors.borderStrong
    : isLiveBusy
      ? colors.statusAccent
      : colors.statusReady;

  // Hero hardware subtitle merges model / platform / OS version into one crisp line (no duplicate rows).
  const platformText = device?.platform ? platformLabel(device.platform) : null;
  const modelText = device?.deviceInfo?.modelLabel?.trim() || null;
  const osText = device?.deviceInfo?.osVersion?.trim() || null;
  const heroSubtitleParts: string[] = [];
  if (modelText) heroSubtitleParts.push(modelText);
  else if (platformText) heroSubtitleParts.push(platformText);
  if (osText) {
    // Avoid repeating "macOS" when osVersion already starts with platform name.
    const formattedOs = platformText && !osText.toLowerCase().includes(platformText.toLowerCase()) && modelText
      ? `${platformText} ${osText}`
      : osText;
    heroSubtitleParts.push(formattedOs);
  }
  const heroSubtitle = heroSubtitleParts.join(' · ') || platformText || unknown;

  const idleLabel = liveStatus ? formatIdleStatus(liveStatus.idleSeconds, t) : null;
  const powerLabel = liveStatus ? formatPowerStatus(liveStatus.onBattery, t) : null;
  const heroStatusText = device?.online
    ? [
        idleLabel ?? (presentation?.statusLabel ?? t('devices.management.currentlyOnline')),
      ].join(' · ')
    : presentation?.state === 'offline'
      ? `${presentation.statusLabel} · ${presentation.statusDetail}`
      : presentation?.statusLabel ?? unknown;

  // Deduplicated spec fields: when the live Bento dashboard is active, CPU model & total RAM
  // are already embedded in their Bento cards and device name/status/OS live in the Hero.
  const specFields: Array<[string, string, string?]> = [];
  if (device) {
    if (!liveReady) {
      if (device.deviceInfo?.cpuLabel) {
        specFields.push(['cpu', device.deviceInfo.cpuLabel]);
      }
      if (device.deviceInfo?.memoryGb) {
        specFields.push(['memory', `${device.deviceInfo.memoryGb} GB`]);
      }
    }
    if (!device.online) {
      specFields.push([
        'lastSeen',
        presentation?.state === 'offline' ? presentation.statusDetail : unknown,
      ]);
    }
    if (officialTelegram) {
      const state = officialTelegram.status === 'connecting' ? t('devices.resources.loading')
        : officialTelegram.status === 'error' ? unknown
        : officialTelegram.bindingState !== 'confirmed' ? t('plugins.notConnected')
        : officialTelegram.status === 'connected' && officialTelegram.available
          ? t('devices.management.currentlyOnline') : t('devices.resources.hostOffline');
      specFields.push([
        'officialTelegram',
        `${officialTelegram.managementLabel} · ${state}`,
        t('devices.companionProfile.channelPlatforms.telegram'),
      ]);
    }
    specFields.push(['deviceId', device.deviceId]);
  }

  const busy = manager.loading || manager.renameSaving || manager.deleteSaving;

  const heroGlyph = device ? (
    <View style={styles.glyphTile}>
      <DevicePlatformGlyph
        color={colors.textPrimary}
        deviceId={device.deviceId}
        modelLabel={device.deviceInfo?.modelLabel}
        name={device.name}
        platform={device.platform}
      />
      <View style={[styles.glyphStatusDot, { backgroundColor: statusRingColor }]} />
    </View>
  ) : null;
  const openTasks = () => push({ pathname: '/devices/[deviceId]', params: { deviceId, name: device?.name ?? '' } });
  const openRemoteDesktop = () => push({
    pathname: '/devices/desktop/[deviceId]',
    params: { deviceId, deviceName: device?.name ?? '' },
  });
  // 这台电脑分享出去的供应商：与设置里的「我分享的供应商」同一页，只看这一台。
  const openProviderShares = () => push({ pathname: '/provider-shares', params: { deviceId } });
  const onCheckUpdateAgain = () => {
    setUpdateFeedback(null);
    void monitoring.checkUpdate();
  };

  return (
    <SafeAreaView
      edges={simpleScreenSafeAreaEdges()}
      style={styles.screen}
      testID="deviceInformation.screen"
    >
      <SimpleStackHeader
        title={t('devices.management.details')}
        backTestID="deviceInformation.back"
        onBack={back}
      />
      {manager.loading && !device ? (
        <ActivityIndicator color={colors.textSecondary} style={styles.loading} />
      ) : null}
      {manager.error ? (
        <ErrorNotice accessibilityRole="alert" style={styles.errorBlock} message={manager.error}>
          <MainWindowActionButton
            action={{
              busy: manager.loading,
              label: t('devices.management.retry'),
              onPress: manager.refresh,
              testID: 'deviceInformation.retry',
            }}
            style={styles.retryButton}
          />
        </ErrorNotice>
      ) : null}
      {!device && !manager.loading && !manager.error ? (
        <Text style={styles.notFound}>
          {t('devices.management.notFound')}
        </Text>
      ) : null}
      {device && heroGlyph && Platform.OS === 'ios' ? (
        <DeviceInformationNativeList
          glyph={heroGlyph}
          title={device.name}
          subtitle={heroSubtitle}
          statusText={heroStatusText}
          power={powerLabel ? { label: powerLabel, onBattery: liveStatus?.onBattery === true } : null}
          actions={canOpen ? { onOpenTasks: openTasks, onOpenRemoteDesktop: openRemoteDesktop } : null}
          onOpenProviderShares={canOpen ? openProviderShares : null}
          update={monitoring.updateEligible ? {
            entry: monitoring.updateEntry,
            feedback: updateFeedback,
            submitting: updateSubmitting,
            onRequestUpdate,
          } : null}
          liveStatus={monitoring.statusEligible ? {
            content: (
              <DeviceLiveStatusSection
                cpuModel={device.deviceInfo?.cpuLabel}
                entry={monitoring.statusEntry}
                onRefresh={() => void monitoring.refreshStatus()}
                refreshing={monitoring.refreshingStatus}
                showHeader={false}
              />
            ),
            canRefresh: monitoring.statusEntry?.kind !== 'update-required',
            refreshing: monitoring.refreshingStatus,
            onRefresh: () => void monitoring.refreshStatus(),
          } : null}
          appVersion={{
            value: device.appVersion ?? unknown,
            eligible: monitoring.updateEligible,
            entry: monitoring.updateEntry,
            onCheckAgain: onCheckUpdateAgain,
            onRequestUpdate,
          }}
          fields={specFields.map(([key, value, label]) => ({
            key,
            value,
            label: label ?? t(`devices.management.fields.${key}`),
          }))}
          busy={busy}
          onRename={() => {
            if (!busy) manager.openRename(device);
          }}
          onDelete={() => {
            if (!busy) manager.openDelete(device);
          }}
          onRefresh={onNativeRefresh}
        />
      ) : device ? (
        <ScrollView
          contentContainerStyle={styles.content}
          refreshControl={(
            <RefreshControl
              colors={[colors.textSecondary]}
              onRefresh={onPullRefresh}
              progressBackgroundColor={colors.surfaceElevated}
              refreshing={pullRefreshing}
              tintColor={colors.textSecondary}
            />
          )}
          style={styles.scroll}
        >
          {/* 1. Hero Device Identity + Primary Thumb-Reach Actions */}
          <View style={styles.heroBlock} testID="deviceInformation.hero">
            <View style={styles.heroTopRow}>
              {heroGlyph}
              <View style={styles.heroCopy}>
                <Text numberOfLines={2} style={styles.heroTitle}>
                  {device.name}
                </Text>
                <Text numberOfLines={1} style={styles.heroSubtitle}>
                  {heroSubtitle}
                </Text>
                <View style={styles.heroMetaRow}>
                  <Text numberOfLines={1} style={styles.heroMetaText}>
                    {heroStatusText}
                  </Text>
                  {powerLabel ? (
                    <View style={styles.heroPowerBadge}>
                      {liveStatus?.onBattery ? (
                        <Battery
                          color={colors.textTertiary}
                          size={iconSize.xs}
                          strokeWidth={iconStroke.regular}
                        />
                      ) : (
                        <Plug
                          color={colors.textTertiary}
                          size={iconSize.xs}
                          strokeWidth={iconStroke.regular}
                        />
                      )}
                      <Text numberOfLines={1} style={styles.heroMetaText}>
                        {powerLabel}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </View>
            </View>

            {canOpen ? (
              <View style={styles.heroActions}>
                <Pressable
                  accessibilityLabel={t('devices.list.menu.showDeviceTasks')}
                  accessibilityRole="button"
                  onPress={openTasks}
                  style={({ pressed }) => [
                    styles.heroPrimaryButton,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="deviceInformation.tasks"
                >
                  <Layers
                    color={colors.ctaText}
                    size={iconSize.md}
                    strokeWidth={iconStroke.regular}
                  />
                  <Text numberOfLines={1} style={styles.heroPrimaryButtonText}>
                    {t('devices.list.menu.showDeviceTasks')}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityLabel={t('remoteDesktop.title')}
                  accessibilityRole="button"
                  onPress={openRemoteDesktop}
                  style={({ pressed }) => [
                    styles.heroSecondaryButton,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                  testID="deviceInformation.remoteDesktopRow"
                >
                  <Monitor
                    color={colors.textPrimary}
                    size={iconSize.md}
                    strokeWidth={iconStroke.regular}
                  />
                  <Text numberOfLines={1} style={styles.heroSecondaryButtonText}>
                    {t('remoteDesktop.title')}
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>

          {/* 2. High-Signal Actionable Update Banner (only when available or updating) */}
          {monitoring.updateEligible ? (
            <DevicePeerUpdateBanner
              entry={monitoring.updateEntry}
              feedbackMessage={updateFeedback}
              onRequestUpdate={onRequestUpdate}
            />
          ) : null}

          {/* 3. Architectural Bento Telemetry Panel (CPU + Memory / Disk) */}
          {monitoring.statusEligible ? (
            <DeviceLiveStatusSection
              cpuModel={device.deviceInfo?.cpuLabel}
              entry={monitoring.statusEntry}
              onRefresh={() => void monitoring.refreshStatus()}
              refreshing={monitoring.refreshingStatus}
            />
          ) : null}

          {/* 供应商分享：这台电脑分享出去的供应商，与设置里的「我分享的供应商」同一页，只看这一台。 */}
          {canOpen ? (
            <SettingsGroup testID="deviceInformation.providerSharesGroup" title={t('providerShare.link.title')}>
              <ActionInfoRow
                accessibilityLabel={t('providerShare.manage.list.title')}
                label={t('providerShare.manage.list.title')}
                onPress={openProviderShares}
                testID="deviceInformation.providerShares"
              />
            </SettingsGroup>
          ) : null}

          {/* 4. Deduplicated System & Version Spec Card */}
          <SettingsGroup title={t('devices.management.systemSection')}>
            <DeviceAppVersionRow
              appVersion={device.appVersion ?? unknown}
              eligible={monitoring.updateEligible}
              entry={monitoring.updateEntry}
              onCheckAgain={onCheckUpdateAgain}
              onRequestUpdate={onRequestUpdate}
            />
            {specFields.map(([key, value, label]) => (
              <View
                key={key}
                style={rowStyles.row}
                testID={`deviceInformation.field.${key}`}
              >
                <View style={rowStyles.rowLine}>
                  <Text style={rowStyles.rowLabel}>
                    {label ?? t(`devices.management.fields.${key}`)}
                  </Text>
                  {/* Android 上 selectable 会让 numberOfLines 的省略失效，长 ID 换行后被行高裁掉一半；
                      设备 ID 改为中间省略，首尾都能看到。 */}
                  <Text
                    ellipsizeMode={key === 'deviceId' ? 'middle' : 'tail'}
                    numberOfLines={key === 'deviceId' ? 1 : 2}
                    style={rowStyles.rowValue}
                  >
                    {value}
                  </Text>
                </View>
              </View>
            ))}
          </SettingsGroup>

          {/* 5. Quiet Device Management Actions */}
          <SettingsGroup title={t('devices.management.manageSection')}>
            <ActionInfoRow
              accessibilityLabel={t('devices.list.menu.renameDevice')}
              chevron={false}
              disabled={busy}
              label={t('devices.list.menu.renameDevice')}
              onPress={() => {
                if (!busy) manager.openRename(device);
              }}
              testID="deviceInformation.rename"
            />
            <ActionInfoRow
              accessibilityLabel={t('devices.management.deleteDevice')}
              chevron={false}
              destructive
              disabled={busy}
              label={t('devices.management.deleteDevice')}
              onPress={() => {
                if (!busy) manager.openDelete(device);
              }}
              testID="deviceInformation.delete"
            />
          </SettingsGroup>
        </ScrollView>
      ) : null}
      <DeviceManagementDialogs manager={manager} onDeleted={back} />
      <PeerUpdateConfirmModal
        error={updateModalError}
        onCancel={() => {
          if (!updateSubmitting) {
            setUpdateTarget(null);
            setUpdateModalError(null);
          }
        }}
        onConfirm={() => void onConfirmUpdate()}
        submitting={updateSubmitting}
        target={updateTarget}
      />
    </SafeAreaView>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  screen: { backgroundColor: colors.surface, flex: 1 },
  scroll: { flex: 1 },
  content: {
    gap: spacing.xl,
    paddingBottom: spacing.xxl,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
  },
  loading: { paddingVertical: spacing.lg },
  errorBlock: { marginHorizontal: spacing.lg, marginBottom: spacing.md },
  // 报错说明:13/18 errorText(黑白系)。
  errorText: { color: colors.errorText, fontSize: typeScale.footnote, fontWeight: fontWeight.regular, lineHeight: lineHeight.caption },
  retryButton: { alignSelf: 'flex-start' },
  // 成句的说明文字:13/18 textSecondary。
  notFound: { color: colors.textSecondary, fontSize: typeScale.footnote, fontWeight: fontWeight.regular, lineHeight: lineHeight.caption, padding: spacing.lg },
  // —— Hero Identity ——
  heroBlock: {
    gap: spacing.lg,
  },
  heroTopRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.lg,
  },
  glyphTile: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    height: 56,
    justifyContent: 'center',
    width: 56,
  },
  glyphStatusDot: {
    borderColor: colors.surface,
    borderRadius: radius.pill,
    borderWidth: 2,
    bottom: -3,
    height: 12,
    position: 'absolute',
    right: -3,
    width: 12,
  },
  heroCopy: {
    flex: 1,
    gap: spacing.xs,
    minWidth: 0,
  },
  heroTitle: {
    color: colors.textPrimary,
    fontSize: typeScale.title,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.title,
  },
  heroSubtitle: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  heroMetaRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  heroMetaText: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  heroPowerBadge: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
  },
  heroActions: {
    flexDirection: 'row',
    gap: spacing.md,
  },
  heroPrimaryButton: {
    alignItems: 'center',
    backgroundColor: colors.cta,
    borderRadius: radius.pill,
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: spacing.lg,
  },
  heroPrimaryButtonText: {
    color: colors.ctaText,
    fontSize: typeScale.bodySmall,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.bodySmall,
  },
  heroSecondaryButton: {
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
  heroSecondaryButtonText: {
    color: colors.textPrimary,
    fontSize: typeScale.bodySmall,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.bodySmall,
  },
});
