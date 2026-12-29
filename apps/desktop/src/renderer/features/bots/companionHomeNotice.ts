import type { TFunction } from 'i18next';
import { toast } from '@/lib/toast';

export function showCompanionHomeChange(t: TFunction, name: string, device = t('bots.cloud.thisComputer')) {
  toast.info(t('bots.cloud.taskListAfterSwitch'), {
    title: t('bots.cloud.switched', { name, device }),
    duration: 8000,
    pauseOnHover: true,
  });
}
