import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { AutoUpdateWindow } from '@cindy/device-link';
import { toast } from '@/lib/toast';
import { SettingsRow } from '@/components/ui/settings-rows';
import { AutoUpdatePolicyRowsView } from '@/components/settings/AboutSection';
import { aboutSettings } from '@/components/settings/AboutSection.settings-search';
import { deserializeAutoUpdateWindow } from '@/features/device-link/autoUpdateWindowOptions';
import {
  peerUpdateStore,
  probePeerUpdate,
  updatePeerAutoUpdatePolicy,
} from '@/features/remote-connection-v2/peerAppUpdate';

export function CloudAutoUpdatePolicy({
  deviceId,
  appVersion,
  disabled,
}: {
  deviceId: string;
  appVersion?: string;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const snapshot = useSyncExternalStore(
    peerUpdateStore.subscribe,
    peerUpdateStore.getSnapshot,
    peerUpdateStore.getSnapshot,
  );
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    void probePeerUpdate(deviceId, { observedVersion: appVersion });
  }, [deviceId, appVersion]);
  const entry = snapshot.entries.get(deviceId);
  const policy = entry && 'policy' in entry ? entry.policy : undefined;
  if (!policy || policy.runtimeKind === 'host' || policy.canManageAutoUpdate !== true) return null;
  if (policy.unattendedInstallSupported === false)
    return (
      <SettingsRow
        title={
          <span id={aboutSettings.autoUpdateLabel.targetId}>
            {t(aboutSettings.autoUpdateLabel.titleKey)}
          </span>
        }
        hint={t('settings.about.linuxUpdateDescription')}
      />
    );
  const save = async (
    patch: { autoRelaunchOnIdle?: boolean; autoUpdateWindow?: AutoUpdateWindow | null },
    success: string,
  ) => {
    setSaving(true);
    try {
      const result = await updatePeerAutoUpdatePolicy(deviceId, patch);
      if (result.ok) toast.success(t(success));
      else toast.error(t('settings.devices.updateDialog.policySaveFailed'));
    } finally {
      setSaving(false);
    }
  };
  return (
    <AutoUpdatePolicyRowsView
      enabled={policy.autoRelaunchOnIdle === true}
      autoUpdateWindow={policy.autoUpdateWindow ?? null}
      timeZone={policy.timeZone}
      disabled={disabled || saving || entry?.kind === 'updating'}
      onToggle={(next) =>
        void save(
          { autoRelaunchOnIdle: next },
          next ? 'settings.about.autoUpdateEnabledToast' : 'settings.about.autoUpdateDisabledToast',
        )
      }
      onWindowChange={(value) =>
        void save(
          { autoUpdateWindow: deserializeAutoUpdateWindow(value) },
          'settings.about.autoUpdateWindowSavedToast',
        )
      }
    />
  );
}
