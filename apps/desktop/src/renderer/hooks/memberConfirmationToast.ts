import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';

export function showMemberConfirmation(result: { pending?: boolean } | { ok: true } | void,
  t: (key: string) => string, success: string, owner = getDataOwnerGeneration()) {
  if (owner !== getDataOwnerGeneration()) return;
  if (!result || !('pending' in result) || !result.pending) { toast.success(success); return; }
  const retry = async () => {
    if (owner !== getDataOwnerGeneration()) return;
    try {
      const next = await window.electronAPI.deviceLink.confirmMemberSettings();
      showMemberConfirmation(next, t, success, owner);
    } catch {
      if (owner === getDataOwnerGeneration()) showMemberConfirmation({ pending: true }, t, success, owner);
    }
  };
  toast.info(t('settings.remoteControl.toast.databasePending'), {
    duration: 0, action: { label: t('commonUi.retry'), onClick: retry },
  });
}
