import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import { selfDeviceName } from '@/components/settings/deviceLabels';
import { useDeleteDeviceDialog } from '@/components/settings/useDeleteDeviceDialog';
import { copyText } from '@/components/settings/useSshAccess';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useAuth } from '@/contexts/AuthContext';
import { deviceSettingsPath } from '@/features/cloud-settings/cloudInstancesLink';
import { openCloudComputerPage } from '@/features/device-link/cloudComputerEntry';
import { isLostRow } from '@/features/remote-connection-v2/updateAll/updatePlan';
import type { UpdateAll } from '@/features/remote-connection-v2/updateAll/useUpdateAll';
import { useLogout } from '@/hooks/useLogout';
import { useSignInToCindy } from '@/hooks/useSignInToCindy';
import { toast } from '@/lib/toast';
import { DeviceIconEditorDialog, type DeviceIconEditorTarget } from '../DeviceIconEditorDialog';
import { forgetDeviceCustomIcon } from '../deviceIconStore';
import { forgetSeenDevice } from '../deviceSeenRegistry';
import {
  closeDeviceStatusModal,
  selectDeviceStatusPage,
  showDeviceStatusList,
} from '../deviceStatusModalStore';
import { rowTarget } from './deviceVersion';
import type { StatusActions, StatusView } from './statusContext';
import type { StatusVisitor } from './statusModel';
import type { UpdateNow } from './useUpdateNow';

const LOCK_OPTION = 'lockScreen';

export interface StatusActionSources
  extends Pick<StatusView, 's' | 'accountKey' | 'cloud' | 'cloudEntry' | 'entryById' | 'wol' | 'control'> {
  update: UpdateAll;
  updateNow: UpdateNow;
  visitors: readonly StatusVisitor[];
  openPair(): void;
  openReleaseNotes(version: string): void;
}

export function useStatusActions(sources: StatusActionSources): { actions: StatusActions; dialogs: ReactNode } {
  const { s, accountKey, cloud, cloudEntry, entryById, wol, control, update, updateNow, visitors } = sources;
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { mode } = useAuth();
  const { confirm, confirmWithCheckboxes } = useConfirmDialog();
  const signInToCindy = useSignInToCindy();
  const { handleLogout } = useLogout();
  const [iconTarget, setIconTarget] = useState<DeviceIconEditorTarget | null>(null);

  const { requestDelete, dialog: deleteDialog } = useDeleteDeviceDialog(async (deviceId) => {
    const removed = await s.remove(deviceId);
    if (removed) {
      forgetDeviceCustomIcon(deviceId);
      forgetSeenDevice(accountKey, deviceId);
      selectDeviceStatusPage('this-device');
      showDeviceStatusList();
    }
    return removed;
  });

  const actions: StatusActions = {
    select: (tab, deviceId) => {
      if (tab !== 'updates' && update.plan.phase === 'done') update.dismissFinished();
      selectDeviceStatusPage(tab, deviceId ?? null);
    },
    back: showDeviceStatusList,
    leaveFor: (path) => {
      closeDeviceStatusModal();
      navigate(path);
    },
    openDesktop: (device) => {
      void window.electronAPI
        .openRemoteDesktop({ deviceId: device.id, name: device.actionName })
        .catch(() => toast.error(t('remoteDesktop.connectionError')));
    },
    openTerminal: (device) => {
      void window.electronAPI
        .openDeviceTerminal({ deviceId: device.id, name: device.actionName })
        .catch(() => toast.error(t('deviceTerminal.openFailed')));
    },
    openSettings: (deviceId) => {
      closeDeviceStatusModal();
      navigate(deviceSettingsPath(deviceId), { state: { returnTo: `${location.pathname}${location.search}` } });
    },
    copyText: (text) => void copyText(text, t),
    wake: (device) => void wol.wake(device.id, device.actionName),
    lock: (device) => void control.remoteLockScreen(device.id, device.actionName),
    askPower: (device, action) => {
      const name = device.actionName;
      const say = (part: string) => t(`settings.devices.wol.${action}Confirm${part}`, { name });
      void confirm({
        title: say('Title'),
        description: say('Description'),
        confirmText: say('Action'),
        confirmVariant: 'destructive',
        layer: 'modal-nested',
      }).then((ok) => {
        if (ok) void wol.remotePower(device.id, name, action);
      });
    },
    askDisconnect: (device, session) => {
      const values = { name: device.actionName, peer: session?.name ?? '' };
      const say = (key: string) => t(`settings.devices.control.${key}`, values);
      void confirmWithCheckboxes({
        title: say(session && !session.mine ? 'disconnectPeerConfirmTitle' : 'disconnectAllConfirmTitle'),
        description: say('disconnectAllConfirmDescription'),
        confirmText: say('disconnectAllConfirmAction'),
        confirmVariant: 'destructive',
        layer: 'modal-nested',
        checkboxes: device.managedCloud ? [] : [{ id: LOCK_OPTION, label: say('lockAfterDisconnectOption') }],
        resolveCheckedOverrides: (checked) =>
          checked.has(LOCK_OPTION)
            ? {
              description: say('disconnectAndLockConfirmDescription'),
              confirmText: say('disconnectAndLockConfirmAction'),
              confirmVariant: 'destructive',
            }
            : undefined,
      }).then(({ ok, checkedIds }) => {
        if (!ok) return;
        void control.forceDisconnect(device.id, device.actionName, {
          peerDeviceId: session?.peerId,
          lockScreen: checkedIds.includes(LOCK_OPTION),
        });
      });
    },
    requestRemove: (device) => requestDelete({ deviceId: device.id, name: device.actionName }),
    rename: (deviceId, name) => {
      const device = s.devices?.find((candidate) => candidate.deviceId === deviceId);
      if (!device) return;
      const shown = device.isSelf ? selfDeviceName(device) : device.name.trim();
      if (name === shown || (name && name === cloud?.baseName?.(device))) return;
      void s.rename(deviceId, name || null);
    },
    editIcon: setIconTarget,
    setRoute: (deviceId, preference) => {
      void window.electronAPI.deviceLink
        .setPeerPathPreference?.(deviceId, preference)
        .catch(() => toast.error(t('settings.remoteControl.v2.popover.routePreferenceFailed')));
    },
    askUpdate: updateNow.ask,
    retryUpdate: (ids) => {
      const row = ids.length === 1 ? update.plan.rows.find(({ id }) => id === ids[0]) : undefined;
      const device = row && entryById.get(row.id)?.device;
      if (device && !update.plan.on && !isLostRow(row)) updateNow.ask(device, rowTarget(row));
      else update.retry(ids);
    },
    installSelf: () => updateNow.askSelf(visitors),
    openPair: sources.openPair,
    openCloudPage: () => {
      if (!cloudEntry) return;
      const action = 'canAdd' in cloudEntry && cloudEntry.canAdd ? 'addCloud' : cloudEntry.action;
      void openCloudComputerPage(cloudEntry, action).catch(() =>
        toast.error(t('settings.remoteControl.cloudComputer.openFailed')),
      );
    },
    openReleaseNotes: sources.openReleaseNotes,
    signIn: () => void (mode === 'cloud' ? handleLogout() : signInToCindy()),
  };

  return {
    actions,
    dialogs: (
      <>
        {deleteDialog}
        {iconTarget ? <DeviceIconEditorDialog target={iconTarget} onClose={() => setIconTarget(null)} /> : null}
      </>
    ),
  };
}
