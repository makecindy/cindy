import { useEffect, useRef } from 'react';
import { Alert } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { PeerUpdateConfirmTarget } from './peerAppUpdateStore';

export function PeerUpdateConfirmModal({
  target,
  submitting,
  error,
  onCancel,
  onConfirm,
}: {
  target: PeerUpdateConfirmTarget | null;
  submitting: boolean;
  error: string | null;
  onCancel(): void;
  onConfirm(): void;
}) {
  const { t } = useTranslation();
  const handlers = useRef({ onCancel, onConfirm });
  handlers.current = { onCancel, onConfirm };

  useEffect(() => {
    if (!target || submitting) return;
    const platformHint =
      target.platform === 'linux'
        ? t('devices.management.peerUpdate.confirm.linuxPermissionHint')
        : target.platform === 'win32'
          ? t('devices.management.peerUpdate.confirm.windowsPermissionHint')
          : null;
    const message = [
      error ?? t('devices.management.peerUpdate.confirm.description', {
        from: target.currentVersion,
        to: target.targetVersion,
      }),
      t(target.busy
        ? 'devices.management.peerUpdate.confirm.busyWarning'
        : 'devices.management.peerUpdate.confirm.interruptionHint'),
      platformHint ?? t('devices.management.peerUpdate.confirm.localPermissionHint'),
    ].filter(Boolean).join('\n\n');
    Alert.alert(
      t('devices.management.peerUpdate.confirm.title', { name: target.deviceName }),
      message,
      [
        {
          text: t('devices.common.cancel'),
          style: 'cancel',
          onPress: () => handlers.current.onCancel(),
        },
        {
          text: t('devices.management.peerUpdate.confirm.action'),
          isPreferred: true,
          onPress: () => handlers.current.onConfirm(),
        },
      ],
      { cancelable: true, onDismiss: () => handlers.current.onCancel() },
    );
  }, [error, submitting, t, target]);

  return null;
}
