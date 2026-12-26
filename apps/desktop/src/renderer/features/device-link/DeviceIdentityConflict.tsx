import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
import type { DeviceLinkIdentityConflict } from '../../../shared/deviceLinkIpc';

export function useDeviceIdentityConflict(): DeviceLinkIdentityConflict | null {
  const [conflict, setConflict] = useState<DeviceLinkIdentityConflict | null>(null);
  useEffect(() => {
    let disposed = false;
    let pushed = false;
    const api = window.electronAPI?.deviceLink;
    const off = api?.onIdentityConflict?.((payload) => {
      pushed = true;
      setConflict(payload.conflict ?? null);
    });
    void Promise.resolve(api?.getState?.())
      .then((state) => {
        if (!disposed && !pushed) setConflict(state?.identityConflict ?? null);
      })
      .catch(() => { });
    return () => {
      disposed = true;
      off?.();
    };
  }, []);
  return conflict;
}

export function DeviceIdentityConflictNotice() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const conflict = useDeviceIdentityConflict();
  const shownFor = useRef<number | null>(null);
  const toastId = useRef<string | null>(null);

  useEffect(() => {
    if (!conflict) {
      if (toastId.current) toast.dismiss(toastId.current);
      toastId.current = null;
      shownFor.current = null;
      return;
    }
    if (shownFor.current === conflict.detectedAt) return;
    shownFor.current = conflict.detectedAt;
    toastId.current = toast.warning(t('settings.devices.identityConflict.toastBody'), {
      title: t('settings.devices.identityConflict.toastTitle', { name: conflict.otherDeviceName }),
      duration: 0,
      dismissLabel: t('settings.devices.identityConflict.toastDismiss'),
      action: {
        label: t('settings.devices.identityConflict.toastAction'),
        onClick: () => navigate('/settings?tab=remote-control&section=devices'),
      },
      onClose: () => { toastId.current = null; },
    });
  }, [conflict, navigate, t]);

  useEffect(() => () => {
    if (toastId.current) toast.dismiss(toastId.current);
  }, []);

  return null;
}

export function useReplaceDeviceIdentity(): { replacing: boolean; replace: (otherName: string) => Promise<void> } {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [replacing, setReplacing] = useState(false);

  const replace = useCallback(async (name: string) => {
    const ok = await confirm({
      title: t('settings.devices.identityConflict.confirmTitle'),
      content: (
        <ul className="flex list-disc flex-col gap-1.5 pl-5 text-13 text-[var(--confirm-desc)]">
          <li>{t('settings.devices.identityConflict.confirmRestart')}</li>
          <li>{t('settings.devices.identityConflict.confirmNewDevice')}</li>
          <li>{t('settings.devices.identityConflict.confirmKeptByOther', { name })}</li>
          <li>{t('settings.devices.identityConflict.confirmOtherUnaffected', { name })}</li>
        </ul>
      ),
      confirmText: t('settings.devices.identityConflict.confirmAction'),
    });
    if (!ok) return;
    setReplacing(true);
    try {
      await window.electronAPI.deviceLink.replaceDeviceIdentity();
    } catch {
      setReplacing(false);
      toast.error(t('settings.devices.identityConflict.failed'));
    }
  }, [confirm, t]);

  return { replacing, replace };
}

export function DeviceIdentityConflictRow({ conflict }: { conflict: DeviceLinkIdentityConflict | null }) {
  return conflict ? <ConfirmedDeviceIdentityConflictRow conflict={conflict} /> : null;
}

function ConfirmedDeviceIdentityConflictRow({ conflict }: { conflict: DeviceLinkIdentityConflict }) {
  const { t } = useTranslation();
  const { replacing, replace } = useReplaceDeviceIdentity();
  const name = conflict.otherDeviceName;
  return (
    <div className="mt-3 flex flex-col gap-2 border-t border-[var(--border-default)] pt-3">
      <span className="text-12 text-[var(--error-fg)]">
        {t('settings.devices.identityConflict.notice', { name })}
      </span>
      {conflict.replaceBlockedBy === 'self-hosted-relay' ? (
        <span className="text-11 text-[var(--text-tertiary)]">
          {t('settings.devices.identityConflict.blockedSelfHostedRelay', { name })}
        </span>
      ) : (
        <div>
          <Button
            variant="secondary"
            size="sm"
            type="button"
            loading={replacing}
            disabled={replacing}
            onClick={() => void replace(name)}
          >
            {t('settings.devices.identityConflict.replace')}
          </Button>
        </div>
      )}
    </div>
  );
}
