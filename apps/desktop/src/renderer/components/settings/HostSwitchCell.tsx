import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { SettingsRow } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import type { HostSwitchState } from '../../../shared/windowSlashCommands';

import { additionalSettings } from './AdditionalSettings.settings-search';
import { useSettingDefinition } from './useSettingDefinition';

export function HostSwitchCell() {
  const setting = useSettingDefinition(additionalSettings.hostSwitch);
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [state, setState] = useState<HostSwitchState | null>(null);
  const [pending, setPending] = useState(false);
  const failed = useCallback((error: unknown) =>
    void toast.error(t(mapIpcErrorToI18nKey(error, { fallback: 'settings.hostSwitch.failed' }))), [t]);

  useEffect(() => {
    let live = true;
    window.electronAPI.hostSwitch?.get().then(value => { if (live) setState(value); }, failed);
    return () => { live = false; };
  }, [failed]);

  const toggle = async (next: boolean) => {
    const api = window.electronAPI.hostSwitch;
    if (!api) return;
    setPending(true);
    try {
      if (!next) {
        setState(await api.set(false));
        toast.success(t('settings.hostSwitch.disabled'));
        return;
      }
      if (!await confirm({
        title: t('settings.hostSwitch.confirmTitle'),
        description: t('settings.hostSwitch.confirmDescription'),
        confirmText: t('settings.hostSwitch.confirmAction'),
      })) return;
      setState(await api.set(true));
      if (await window.electronAPI.anyActivityBlockingRelaunch().catch(() => true) && !await confirm({
        title: t('settings.betaChannel.restartTitle'),
        description: t('settings.betaChannel.restartBusyDescription'),
        confirmText: t('settings.betaChannel.restartNow'),
        cancelText: t('settings.betaChannel.restartLater'),
      })) return;
      await api.relaunch();
    } catch (error) {
      failed(error);
    } finally {
      setPending(false);
    }
  };

  return (
    <SettingsRow
      {...setting.anchorProps}
      title={setting.title}
      hint={state?.postponed
        ? t(state.postponedReason === 'unsent'
          ? 'profileHandover.SWITCH_POSTPONED_UNSENT'
          : state.postponedReason === 'busy'
            ? 'profileHandover.SWITCH_POSTPONED_BUSY'
            : 'profileHandover.SWITCH_POSTPONED')
        : state?.failed ? t('settings.hostSwitch.notStarted') : setting.description}
      trailing={
        <Switch
          {...setting.controlProps}
          checked={state?.enabled === true}
          disabled={pending || state === null}
          onCheckedChange={value => void toggle(value)}
          aria-label={setting.title}
        />
      }
    />
  );
}
