import { ConnectionNoticeOverlay, useDelayedConnectionNotice } from './ConnectionNoticeOverlay';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { LoaderCircle } from 'lucide-react-native';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { Text } from '@/components/AppText';
import { isPeerAppNotRunningError } from '@cindy/maker-shared/device-link-contract';
import type { DeviceLinkConnectionIssue, DeviceLinkStatus } from '@cindy/device-link';
import {
  connectionHealthCopy,
  describeRemoteError,
  isAutoRecoveringRemoteError,
  relayStatusHint,
  relayStatusLabel,
} from '@/device-link/remoteStatus';
import { useLocalNetworkStatus } from '@/device-link/localNetworkStatus';
import { useMobileDeviceRejoin } from '@/device-link/deviceRejoin';
import { MainWindowActionButton, StatusDot } from '@/components/MobilePrimitives';
import {
  isBlockingConnectionIssue,
  resolveConnectionBannerSyncActionVisibility,
  resolveConnectionBannerVisibility,
  resolveVisibleConnectionError,
} from '@/components/connectionBannerVisibility';
import { fontWeight, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { iconSize, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';

export function useShowConnectionBanner(
  status: DeviceLinkStatus,
  error: string | null,
  issue: DeviceLinkConnectionIssue | null,
  deviceUnresponsive = false,
): boolean {
  const network = useLocalNetworkStatus();
  if (network === 'unavailable') return false;
  const offline = status !== 'online';
  return resolveConnectionBannerVisibility({
    offline,
    connecting: status === 'connecting',
    offlineLongEnough: true,
    hasError: Boolean(resolveVisibleConnectionError(error, deviceUnresponsive)),
    hasIssue: isBlockingConnectionIssue(issue),
    hasUnstableIssue: false,
    deviceUnresponsive: false,
  });
}

export function ConnectionBanner({
  status,
  loading,
  density = 'default',
  deviceUnresponsive = false,
  error,
  requestErrorAutoRecovering,
  issue = null,
  lastSyncedAt,
  onSync,
  variant = 'bar',
  recovery,
  cachedOnly = false,
}: {
  status: DeviceLinkStatus;
  loading: boolean;
  density?: 'default' | 'compact';
  deviceUnresponsive?: boolean;
  error: string | null;
  requestErrorAutoRecovering?: boolean;
  issue?: DeviceLinkConnectionIssue | null;
  lastSyncedAt: number | null;
  onSync(): void;
  variant?: 'bar' | 'inline';
  recovery?: 'syncing' | 'recovered';
  cachedOnly?: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  const network = useLocalNetworkStatus();
  const networkUnavailable = network === 'unavailable';
  const active = useShowConnectionBanner(status, error, issue, deviceUnresponsive);
  const deviceDisconnected = !networkUnavailable && status === 'online' && cachedOnly;
  const visible = useDelayedConnectionNotice(deviceDisconnected || active);
  const activeIssue = status !== 'online' && isBlockingConnectionIssue(issue) ? issue : null;
  const rejoin = useMobileDeviceRejoin(networkUnavailable ? null : activeIssue);
  const showUnresponsive = false;
  const effectiveError = resolveVisibleConnectionError(error, deviceUnresponsive);
  const healthCopy = connectionHealthCopy({
    network, status, issue: activeIssue,
    deviceDisconnected,
    deviceUnresponsive: showUnresponsive,
  });
  const friendlyError = healthCopy ? null : describeRemoteError(effectiveError);
  const appNotRunning = !healthCopy && effectiveError !== null && isPeerAppNotRunningError(effectiveError);
  const autoRecoveringRequest = requestErrorAutoRecovering ?? (!appNotRunning && isAutoRecoveringRemoteError(effectiveError));
  const showRecoveryProgress = !networkUnavailable && !deviceDisconnected && !activeIssue
    && (status === 'connecting' || recovery === 'syncing'
      || (friendlyError !== null && autoRecoveringRequest));
  const showSyncAction = !networkUnavailable && !deviceDisconnected && resolveConnectionBannerSyncActionVisibility({
    online: status === 'online',
    hasActiveIssue: activeIssue !== null,
    deviceUnresponsive: showUnresponsive,
    hasRequestError: friendlyError !== null,
    requestErrorAutoRecovering: autoRecoveringRequest,
  });
  const tone = networkUnavailable || deviceDisconnected ? 'off' : activeIssue
    ? 'off'
    : friendlyError ? 'unavailable' : recovery === 'syncing' ? 'busy' : status === 'online' ? 'ready' : status === 'connecting' ? 'busy' : 'off';
  const compact = density === 'compact';
  const title = healthCopy?.title ?? (friendlyError ? t('deviceLink.syncFailed') : status === 'online' && recovery
    ? t(`deviceLink.recovery.${recovery}`) : relayStatusLabel(status));
  const copy = healthCopy?.hint ?? friendlyError ?? (status === 'online' && recovery === 'syncing'
    ? t('deviceLink.recovery.syncingHint') : relayStatusHint(status, lastSyncedAt));
  if (!visible) return null;
  return (
    <ConnectionNoticeOverlay>
    <View
      style={[
        styles.root,
        compact && styles.rootCompact,
        variant === 'inline' && styles.rootInline,
        (friendlyError || activeIssue) && styles.rootError,
      ]}
      testID="connection.banner"
    >
      <StatusDot tone={tone} pulsing={!networkUnavailable && !deviceDisconnected && !activeIssue && (status === 'connecting' || recovery === 'syncing')} />
      <View style={[styles.textBlock, compact && styles.textBlockCompact]}>
        <Text
          ellipsizeMode="tail"
          numberOfLines={compact && appNotRunning ? 2 : 1}
          style={styles.title}
          testID="connection.title"
        >
          {compact ? appNotRunning ? copy : `${title} · ${copy}` : title}
        </Text>
        {!compact ? (
          <Text
            ellipsizeMode="tail"
            numberOfLines={friendlyError || activeIssue ? 2 : 1}
            style={styles.copy}
            testID="connection.copy"
          >
            {copy}
          </Text>
        ) : null}
      </View>
      {rejoin.visible ? (
        <ConnectionRejoinButton busy={rejoin.busy} onPress={rejoin.run} />
      ) : showSyncAction ? (
        <ConnectionSyncButton
          compact={compact}
          loading={loading}
          onPress={onSync}
          testID="connection.syncButton"
        />
      ) : showRecoveryProgress ? (
        <ConnectionRecoveryProgress />
      ) : null}
    </View>
    </ConnectionNoticeOverlay>
  );
}

export function ConnectionRecoveryProgress() {
  const { colors } = useTheme();
  const reduceMotion = useReduceMotionEnabled();
  return <View accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
    {reduceMotion === false ? (
    <ActivityIndicator
      color={colors.textSecondary}
      size="small"
      testID="connection.recoveryProgress"
    />
  ) : (
    <LoaderCircle
      color={colors.textSecondary}
      size={iconSize.action}
      testID="connection.recoveryProgressStatic"
    />
    )}
  </View>;
}

export function ConnectionRejoinButton({ busy, onPress }: { busy: boolean; onPress(): void }) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  return (
    <MainWindowActionButton
      action={{
        accessibilityLabel: busy ? t('deviceLink.rejoin.busy') : t('deviceLink.rejoin.action'),
        busy,
        disabled: busy,
        label: t('deviceLink.rejoin.action'),
        onPress,
        testID: 'connection.rejoinButton',
      }}
      density="compact"
      style={styles.button}
    />
  );
}

function ConnectionSyncButton({
  compact,
  loading,
  onPress,
  testID,
}: {
  compact: boolean;
  loading: boolean;
  onPress(): void;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  return (
    <MainWindowActionButton
      action={{
        accessibilityLabel: loading ? t('deviceLink.resyncing') : t('deviceLink.resync'),
        busy: loading,
        disabled: loading,
        label: compact ? t('deviceLink.syncShort') : t('deviceLink.resync'),
        onPress,
        testID,
      }}
      density="compact"
      style={styles.button}
    />
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  root: {
    backgroundColor: colors.surfaceElevated,
    borderRadius: radius.container,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 48,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
  },
  rootCompact: {
    minHeight: 36,
    paddingVertical: 2,
  },
  rootInline: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    minHeight: 42,
    paddingHorizontal: spacing.md,
  },
  rootError: {
    backgroundColor: colors.surfaceElevated,
  },
  textBlock: {
    flex: 1,
    gap: spacing.xs,
    minWidth: 0,
  },
  textBlockCompact: {
    gap: 0,
  },
  title: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  copy: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  button: {
    minHeight: 30,
    minWidth: 0,
    paddingHorizontal: spacing.sm,
  },
});
