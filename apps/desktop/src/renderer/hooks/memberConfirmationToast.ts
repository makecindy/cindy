import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';

export function showMemberConfirmation(result: { pending?: boolean; confirmationId?: string } | { ok: true } | void,
  t: (key: string) => string, success: string, owner = getDataOwnerGeneration()) {
  if (owner !== getDataOwnerGeneration()) return;
  if (!result || !('pending' in result) || !result.pending) { toast.success(success); return; }
  const retry = async () => {
    if (owner !== getDataOwnerGeneration() || !result.confirmationId) { toast.error(t('groupTools.ownerChanged')); return; }
    try {
      const next = await window.electronAPI.deviceLink.confirmMemberSettings(result.confirmationId);
      showMemberConfirmation(next.pending ? result : next, t, success, owner);
    } catch (error) {
      if (owner !== getDataOwnerGeneration() || String(error).includes('MEMBER_CONFIRMATION_EXPIRED')) toast.error(t('groupTools.ownerChanged'));
      else showMemberConfirmation(result, t, success, owner);
    }
  };
  toast.info(t('settings.remoteControl.toast.databasePending'), {
    duration: 0, action: { label: t('commonUi.retry'), onClick: retry },
  });
}
