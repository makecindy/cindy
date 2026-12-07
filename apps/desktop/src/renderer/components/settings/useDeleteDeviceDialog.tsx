import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import type { DeviceLinkSettings } from '@/hooks/useDeviceLinkSettings';

type DeleteTarget = { deviceId: string; name: string };

export function useDeleteDeviceDialog(remove: DeviceLinkSettings['remove']) {
  const { t } = useTranslation();
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const returnFocus = useRef<() => HTMLElement | null>(null);
  const requestDelete = (target: DeleteTarget, restoreFocus?: () => HTMLElement | null) => {
    returnFocus.current = restoreFocus ?? null;
    setDeleteTarget(target);
  };
  const [deleting, setDeleting] = useState(false);
  const deletePending = useRef(false);

  const handleDelete = async () => {
    if (!deleteTarget || deletePending.current) return;
    const { deviceId } = deleteTarget;
    deletePending.current = true;
    setDeleting(true);
    try {
      if (await remove(deviceId)) {
        revokedDevicesStore.clearRevoked(deviceId);
        setDeleteTarget(null);
      }
    } finally {
      deletePending.current = false;
      setDeleting(false);
    }
  };

  const dialog = (
    <ConfirmDialog
      open={deleteTarget !== null}
      onOpenChange={(open) => {
        if (!open && !deletePending.current) setDeleteTarget(null);
      }}
      title={t('settings.devices.deleteTitle', { name: deleteTarget?.name ?? '' })}
      description={t(deleteTarget?.deviceId.startsWith('cloud-device-')
        ? 'settings.devices.deleteCloudMessage' : 'settings.devices.deleteMessage')}
      confirmText={t('settings.devices.delete')}
      confirmVariant="destructive"
      restoreFocusTarget={() => returnFocus.current?.() ?? null}
      loading={deleting}
      onConfirm={() => void handleDelete()}
    />
  );

  return { requestDelete, deleting, dialog };
}
