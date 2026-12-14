import { i18n } from '@/i18n';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';

import { toast } from './toast';

export interface AutoPermissionFallbackPayload {
  sessionId: string;
  from: 'auto';
  to: 'ask';
  reason: 'classifier_unavailable';
  status: number;
}

function isAutoPermissionFallbackPayload(value: unknown): value is AutoPermissionFallbackPayload {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Partial<AutoPermissionFallbackPayload>;
  return (
    typeof payload.sessionId === 'string' &&
    payload.from === 'auto' &&
    payload.to === 'ask' &&
    payload.reason === 'classifier_unavailable' &&
    typeof payload.status === 'number'
  );
}

export function handleAutoPermissionFallback(): void {
  toast.warning(i18n.t('newChat.permissionSelector.autoFallback'));
}

export function installAutoPermissionFallbackToastListener(): () => void {
  const offLocal = window.electronAPI.maker.onAutoPermissionFallback(handleAutoPermissionFallback);
  const offRemote = window.electronAPI.deviceLink?.onRemotePush?.((push, localOwnerStamp) => {
    if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
    if (
      push.channel === 'maker:auto-permission:fallback' &&
      isAutoPermissionFallbackPayload(push.payload)
    ) {
      handleAutoPermissionFallback();
    }
  });
  return () => {
    offLocal();
    offRemote?.();
  };
}
