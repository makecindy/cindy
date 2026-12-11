import { additionalSettings } from './AdditionalSettings.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Switch } from '@/components/ui/switch';
import { SettingsRow } from '@/components/ui/settings-rows';
import { toast } from '@/lib/toast';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useBetaChannelSettings } from '@/hooks/useBetaChannelSettings';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';

export function BetaChannelCell() {
  const setting = useSettingDefinition(additionalSettings.betaChannel);
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const { state, setEnableBeta } = useBetaChannelSettings();
  const [pending, setPending] = useState(false);

  const handleToggle = useCallback(
    async (next: boolean) => {
      setPending(true);
      try {
        if (next) {
          const { available } = await window.electronAPI.probeBetaChannel();
          if (!available) {
            toast.error(t('settings.betaChannel.unavailable'));
            return;
          }
        }
        await setEnableBeta(next);
        if (next) {
          const restart = await confirm({
            title: t('settings.betaChannel.restartTitle'),
            description: t('settings.betaChannel.restartDescription'),
            confirmText: t('settings.betaChannel.restartNow'),
            cancelText: t('settings.betaChannel.restartLater'),
            autoFocusConfirm: true,
          });
          if (!restart) return;
          let hasInFlight = true;
          try {
            hasInFlight = await window.electronAPI.anyActivityBlockingRelaunch();
          } catch {
            hasInFlight = true;
          }
          if (hasInFlight) {
            const confirmed = await confirm({
              title: t('settings.betaChannel.restartTitle'),
              description: t('settings.betaChannel.restartBusyDescription'),
              confirmText: t('settings.betaChannel.restartNow'),
              cancelText: t('settings.betaChannel.restartLater'),
            });
            if (!confirmed) return;
          }
          await window.electronAPI.relaunchForChannelChange();
        } else {
          toast.success(t('settings.betaChannel.toast.disabled'));
        }
      } catch (err) {
        toast.error(
          t(mapIpcErrorToI18nKey(err, { fallback: 'settings.betaChannel.toast.toggleFailed' })),
        );
      } finally {
        setPending(false);
      }
    },
    [confirm, setEnableBeta, t],
  );

  return (
    <SettingsRow
      {...setting.anchorProps}
      title={setting.title}
      hint={setting.description}
      trailing={
        <Switch
          {...setting.controlProps}
          checked={state.enableBeta}
          disabled={pending || state.loading}
          onCheckedChange={(v) => void handleToggle(v)}
          aria-label={t('settings.betaChannel.toggleAria')}
        />
      }
    />
  );
}
