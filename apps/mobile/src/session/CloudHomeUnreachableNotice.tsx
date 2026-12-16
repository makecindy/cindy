import { useEffect, useState } from 'react';
import { useIsFocused } from 'expo-router';
import type { RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { useHomeRosterReader } from './HomeRosterContext';
import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { lineHeight, radius, spacing, typeScale, useThemedStyles, type ThemeColors } from '@/theme';
import { CompanionCardButton } from './CompanionCardButton';
import { isDurableOutboxHandedOff, type DurableOutboxRecord } from './durableOutbox';
import type { MobileOutboxConnectionState } from './sessionOutbox';

export const CLOUD_HOME_UNREACHABLE_AFTER_MS = 15_000;

export function isMessageWaitingForCloudHome(
  records: readonly Pick<DurableOutboxRecord, 'deviceId' | 'item' | 'state' | 'retrySafe' | 'historyConfirmed' | 'cleanupOutcome' | 'cancelRequested' | 'suspended'>[],
  target: { deviceId: string; sessionId: string },
  connection: Pick<MobileOutboxConnectionState, 'relayOnline' | 'targetAvailable' | 'deviceUnresponsive'>,
): boolean {
  if (!connection.relayOnline || (connection.targetAvailable !== false && !connection.deviceUnresponsive)) return false;
  const head = records.find(record => record.deviceId === target.deviceId && record.item.sessionId === target.sessionId
    && record.cleanupOutcome === undefined && !isDurableOutboxHandedOff(record));
  return !!head && (head.state === 'queued' || head.state === 'sending') && !head.cancelRequested && !head.suspended;
}

export function useSustained(waiting: boolean, afterMs = CLOUD_HOME_UNREACHABLE_AFTER_MS): boolean {
  const [sustained, setSustained] = useState(false);
  useEffect(() => {
    if (!waiting) { setSustained(false); return; }
    const timer = setTimeout(() => setSustained(true), afterMs);
    return () => clearTimeout(timer);
  }, [afterMs, waiting]);
  return waiting && sustained;
}

export function PendingCloudHomeNotice({ host, sessionReady, networkAvailable, sendUnreachable, onSwitch }: {
  host: RemoteResourceHostTarget; sessionReady: boolean; networkAvailable: boolean; sendUnreachable: boolean; onSwitch(): void;
}) {
  const focused = useIsFocused();
  const [connected, setConnected] = useState(false);
  const observing = focused && networkAvailable && !connected && !sessionReady;
  const shared = useHomeRosterReader(observing);
  const online = shared?.roster.isOnline(host) === true;
  useEffect(() => {
    if (sessionReady || online) setConnected(true);
  }, [online, sessionReady]);
  const unreachable = observing && !online && shared?.roster.isHostPending(host) === false;
  if (!unreachable && !sendUnreachable) return null;
  return <CloudHomeUnreachableNotice deviceName={host.deviceName} sendUnreachable={sendUnreachable} onSwitch={onSwitch} />;
}

export function CloudHomeUnreachableNotice({ deviceName, sendUnreachable = true, onSwitch }: {
  deviceName: string; sendUnreachable?: boolean; onSwitch(): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  return <View style={styles.card} accessibilityRole="alert" testID="cloudHome.unreachable">
    <Text style={styles.copy}>{t(sendUnreachable ? 'devices.cloudCompanion.sendUnreachable' : 'devices.cloudCompanion.homeUnreachable', { device: deviceName })}</Text>
    <CompanionCardButton primary label={t('devices.cloudCompanion.switchAction')} onPress={onSwitch} testID="cloudHome.unreachable.switch" />
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  card: {
    gap: spacing.sm, marginHorizontal: spacing.lg, marginTop: spacing.sm, padding: spacing.md,
    borderRadius: radius.container, backgroundColor: colors.surfaceElevated,
  },
  copy: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
});
