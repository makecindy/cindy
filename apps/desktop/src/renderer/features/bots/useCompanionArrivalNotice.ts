import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import type { CompanionArrivalNoticeKind } from '../../../shared/companionCloud';
import { companionCloudApi, refreshCompanionCloudSettled, useCompanionCloud } from './companionCloudStore';

const ARRIVAL_NOTICE_KEYS: Record<CompanionArrivalNoticeKind, string> = {
  permissions: 'bots.cloud.arrivalPermissions',
  model: 'bots.cloud.arrivalModel',
  model_setup: 'bots.cloud.arrivalModelSetup',
  partial_content: 'bots.cloud.arrivalPartialContent',
};

const shown = new Map<string, { owner: DataOwnerGeneration; batch: string }>();

export function useCompanionArrivalNotice(botId: string | undefined, name: string | undefined): void {
  const { t } = useTranslation();
  const notices = useCompanionCloud().actors.find((actor) => actor.externalId === botId)?.arrivalNotices;
  useEffect(() => {
    if (!botId || !notices?.length) return;
    const batch = notices.join(',');
    const known = shown.get(botId);
    if (known && known.batch === batch && isDataOwnerGenerationCurrent(known.owner)) return;
    const entry = { owner: getDataOwnerGeneration(), batch };
    shown.set(botId, entry);
    for (const notice of notices) {
      toast.info(t(ARRIVAL_NOTICE_KEYS[notice] ?? 'bots.cloud.arrivalPermissions', { name: name ?? '' }));
    }
    void Promise.resolve(companionCloudApi()?.dismissCompanionArrivalNotices?.(botId))
      .then(() => refreshCompanionCloudSettled(), () => undefined)
      .finally(() => { if (shown.get(botId) === entry) shown.delete(botId); });
  }, [botId, name, notices, t]);
}
