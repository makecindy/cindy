import { useEffect, useRef } from 'react';
import { Alert } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { PeerUpdateConfirmTarget } from './peerAppUpdateStore';

/**
 * iOS:远程更新的二次确认使用系统 Alert,与删除设备的确认同一形态。
 * 正文依次是更新说明、运行中任务提醒与平台权限提示;确认后弹窗收起,等待期间由
 * 列表行 / 详情页显示「更新中」。失败时重新弹出同一确认,正文换成失败原因,可直接重试或取消。
 */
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
      target.busy ? t('devices.management.peerUpdate.confirm.busyWarning') : null,
      platformHint,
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
