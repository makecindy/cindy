import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  COMPANION_CLOUD_CAPS_CHANNEL,
  COMPANION_CLOUD_HAND_OVER_CHANNEL,
  COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION,
  COMPANION_CLOUD_TARGETS_CHANNEL,
  companionCloudCapsVersion,
  isCloudDeviceId,
  parseCompanionCloudRemoteActionResult,
  parseCompanionCloudRemoteTargets,
  type CompanionCloudRemoteActionResult,
  type CompanionCloudRemoteTarget,
} from '@cindy/device-link';
import { withTransientRemoteRetry } from '@cindy/maker-shared/device-link-contract';
import { Text } from '@/components/AppText';
import { deviceDisplayName, knownMobileDeviceName } from '@/device-link/deviceName';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { lineHeight, spacing, typeScale } from '@/theme/tokens';
import { CompanionSettingsRow } from './CompanionSettingsRow';
import { CompanionSheet } from './CompanionSheet';
import { cloudHomeTargets } from '@/chat/cloudCompanion';

type Phase =
  | { kind: 'loading' }
  | { kind: 'ready'; targets: CompanionCloudRemoteTarget[] }
  | { kind: 'note'; key: 'homeOutdated' | 'homeUnreachable' | 'devicesFailed' | 'noTargets' }
  | { kind: 'moving'; target: CompanionCloudRemoteTarget };

export function CloudHomeSwitchSheet({ visible, onClose, botId, name, homeDeviceId, homeName, selfDeviceId, onMoved, readHome }: {
  visible: boolean;
  onClose: () => void;
  botId: string;
  name: string;
  homeDeviceId: string;
  homeName: string;
  selfDeviceId?: string | null;
  onMoved: (target: CompanionCloudRemoteTarget) => void;
  readHome: () => Promise<string | null>;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { invoke, openLink } = useDeviceLinkActions();
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    let live = true;
    setPhase({ kind: 'loading' });
    setError(null);
    void (async () => {
      const capsRaw = await withTransientRemoteRetry(async () => {
        if (openLink) await openLink(homeDeviceId);
        return invoke(homeDeviceId, COMPANION_CLOUD_CAPS_CHANNEL, []);
      }, { maxAttempts: 3, shouldRetry: () => live }).catch(() => null);
      const version = companionCloudCapsVersion(capsRaw);
      if (!live) return;
      if (version === 0) { setPhase({ kind: 'note', key: 'homeUnreachable' }); return; }
      if (version < COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION) { setPhase({ kind: 'note', key: 'homeOutdated' }); return; }
      try {
        const rawTargets = await withTransientRemoteRetry(
          () => invoke(homeDeviceId, COMPANION_CLOUD_TARGETS_CHANNEL, []),
          { maxAttempts: 3, shouldRetry: () => live },
        );
        const targets = cloudHomeTargets(parseCompanionCloudRemoteTargets(rawTargets),
          homeDeviceId, selfDeviceId ?? null);
        if (live) setPhase(targets.length ? { kind: 'ready', targets } : { kind: 'note', key: 'noTargets' });
      } catch {
        if (live) setPhase({ kind: 'note', key: 'devicesFailed' });
      }
    })();
    return () => { live = false; };
  }, [homeDeviceId, invoke, openLink, selfDeviceId, visible]);

  const move = async (target: CompanionCloudRemoteTarget, whenBusy?: 'wait' | 'stop') => {
    const offered = phase.kind === 'ready' ? phase.targets : [target];
    setPhase({ kind: 'moving', target });
    setError(null);
    let result: CompanionCloudRemoteActionResult;
    try {
      result = parseCompanionCloudRemoteActionResult(await invoke(homeDeviceId, COMPANION_CLOUD_HAND_OVER_CHANNEL,
        whenBusy ? [botId, target.deviceId, { whenBusy }] : [botId, target.deviceId]));
    } catch {
      const now = await readHome().catch(() => undefined);
      result = now === target.deviceId ? { ok: true as const }
        : typeof now === 'string' && now !== homeDeviceId ? { ok: false as const, code: 'HOME_CONFLICT' }
          : { ok: false as const, code: 'OFFLINE' };
    }
    if (result.ok) { onMoved(target); return; }
    setPhase({ kind: 'ready', targets: offered });
    if (result.code === 'BUSY' && !whenBusy) {
      Alert.alert(t('devices.cloudCompanion.busyTitle', { name }), t('devices.cloudCompanion.busyDescription', { name, device: target.name }), [
        { text: t('devices.common.cancel'), style: 'cancel' },
        { text: t('devices.cloudCompanion.busyStop'), style: 'destructive', onPress: () => void move(target, 'stop') },
        { text: t('devices.cloudCompanion.busyWait'), onPress: () => void move(target, 'wait') },
      ]);
      return;
    }
    const cloud = isCloudDeviceId(target.deviceId);
    const errorKey = result.code === 'BUSY' ? 'transferBusy'
      : result.code === 'SKILL_TARGET_OUTDATED' ? (cloud ? 'skillTargetOutdated' : 'desktopSkillTargetOutdated')
      : result.code === 'TARGET_OUTDATED' ? (cloud ? 'projectMoveRefused' : 'targetOutdated')
      : result.code === 'HOME_CONFLICT' ? 'switchConflict' : 'switchFailed';
    setError(t(`devices.cloudCompanion.${errorKey}`, {
      name, device: target.name, context: result.oversizedSkill ? 'skill' : undefined, ...result.oversizedSkill,
    }));
  };

  const confirm = (target: CompanionCloudRemoteTarget) => {
    const description = t('devices.cloudCompanion.moveDescription', { name, device: target.name });
    const limitedNote = isCloudDeviceId(target.deviceId) ? 'devices.cloudCompanion.projectUnavailableNote' : 'devices.cloudCompanion.olderTargetNote';
    Alert.alert(t('devices.cloudCompanion.moveTitle', { name, device: target.name }), target.outdated
      ? `${description}\n\n${t(limitedNote, { device: target.name })}` : description, [
      { text: t('devices.common.cancel'), style: 'cancel' },
      { text: t('devices.cloudCompanion.moveAction', { device: target.name }), onPress: () => void move(target) },
    ]);
  };

  const knownHomeName = knownMobileDeviceName(homeDeviceId, homeName);
  const homeDisplayName = knownHomeName ?? deviceDisplayName(homeDeviceId);

  return <CompanionSheet visible={visible} onClose={onClose} title={t('devices.cloudCompanion.homeTitle')} preventDismiss={phase.kind === 'moving'} testID="cloudHome.sheet">
    <View style={styles.content}>
      {knownHomeName ? <Text style={styles.note}>{t('devices.cloudCompanion.runsOn', { device: knownHomeName })}</Text> : null}
      {phase.kind === 'loading' || phase.kind === 'moving' ? <ActivityIndicator style={styles.spinner} /> : null}
      {phase.kind === 'moving' ? <Text style={styles.note}>{t('devices.cloudCompanion.moving', { name, device: phase.target.name })}</Text> : null}
      {phase.kind === 'note' ? <Text style={styles.note}>{t(`devices.cloudCompanion.${phase.key}`, { device: homeDisplayName })}</Text> : null}
      {phase.kind === 'ready' ? phase.targets.map(target => {
        const moveLabel = t('devices.cloudCompanion.moveTo', { device: deviceDisplayName(target.deviceId, target.name) });
        const limitedLabel = isCloudDeviceId(target.deviceId) ? 'devices.cloudCompanion.projectUnavailable' : 'devices.cloudCompanion.olderTarget';
        return <CompanionSettingsRow key={target.deviceId} icon={null} trailing="chevron"
          label={target.outdated ? `${moveLabel} · ${t(limitedLabel)}` : moveLabel}
          onPress={() => confirm(target)} testID={`cloudHome.target.${target.deviceId}`} />;
      }) : null}
      {error ? <Text style={styles.note} accessibilityRole="alert">{error}</Text> : null}
    </View>
  </CompanionSheet>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  content: { gap: spacing.sm, paddingBottom: spacing.lg },
  note: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  spinner: { marginVertical: spacing.md },
});
