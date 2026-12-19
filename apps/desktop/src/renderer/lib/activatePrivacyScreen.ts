import type { TFunction } from 'i18next';

import { AWAY_GUARD_ACTIVATE_DELAY_MS } from '../../shared/awayGuard';
import { toast } from '@/lib/toast';

let activating = false;

export async function activatePrivacyScreenFromUi(options: {
  t: TFunction;
  onStartingChange?: (starting: boolean) => void;
  onOpenSettings?: () => void;
}): Promise<boolean> {
  if (activating) return false;
  const activate = window.electronAPI?.windowBehavior?.activateAwayGuard;
  if (!activate) return false;
  activating = true;
  options.onStartingChange?.(true);
  const startingToastId = toast.info(options.t('awayGuard.quickAction.starting'), {
    duration: AWAY_GUARD_ACTIVATE_DELAY_MS,
  });
  try {
    const result = await activate();
    toast.dismiss(startingToastId);
    if (result.ok) return true;
    if (result.reason === 'permission') {
      toast.error(options.t('settings.windowBehavior.awayGuard.permissionMissing'), {
        action: {
          label: options.t('regionScreenshot.permission.openSettings'),
          onClick: () => {
            const openPermission = window.electronAPI?.remoteDesktop?.openPermission;
            if (openPermission) {
              void openPermission('accessibility').catch(() => {
                options.onOpenSettings?.();
              });
              return;
            }
            options.onOpenSettings?.();
          },
        },
      });
    } else if (result.reason === 'checkFailed') {
      toast.error(options.t('settings.windowBehavior.awayGuard.checkFailed'));
    } else {
      toast.error(options.t('settings.windowBehavior.awayGuard.previewUnavailable'));
    }
    return false;
  } catch {
    toast.dismiss(startingToastId);
    toast.error(options.t('settings.windowBehavior.awayGuard.previewUnavailable'));
    return false;
  } finally {
    activating = false;
    options.onStartingChange?.(false);
  }
}
