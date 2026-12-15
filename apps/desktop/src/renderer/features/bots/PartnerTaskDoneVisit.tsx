import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { useBotGroupList } from './botGroupStore';
import { taskCreatorFilterKey } from './cindyDeviceRoster';
import { useCompanionCloud } from './companionCloudStore';
import { acknowledgePartnerTaskDone } from './partnerTaskDoneAckStore';
import { useCompanionNestedTasks } from './useCompanionNestedTasks';
import { useRemoteCindyIds } from './useRemoteBots';

export function PartnerTaskDoneVisit({ bot }: { bot: BotChatIdentity }) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
  const cloud = useCompanionCloud();
  const cindyIds = useRemoteCindyIds();
  const { groups } = useBotGroupList();
  const partners = useMemo(() => [{ rowKey: 'visit', bot: {
    id: bot.id, templateId: bot.templateId, deviceId: bot.deviceId, sessionId: bot.sessionId,
  } }], [bot.id, bot.templateId, bot.deviceId, bot.sessionId]);
  const { nestedTasksByPartner } = useCompanionNestedTasks(partners, groups);
  const partnerKey = taskCreatorFilterKey(cindyIds.has(bot.id) ? { ...bot, templateId: 'cindy' } : bot, cloud);
  const initial = useRef<{ visit: string; consumed: boolean } | null>(null);
  const summary = nestedTasksByPartner.get('visit');
  useEffect(() => {
    const visit = JSON.stringify([owner.dataOwnerId, owner.generation, bot.id, bot.deviceId, bot.sessionId]);
    if (initial.current?.visit !== visit) initial.current = { visit, consumed: false };
    if (initial.current.consumed || !summary || summary.initialSnapshotReady !== true) return;
    initial.current.consumed = true;
    acknowledgePartnerTaskDone(owner.dataOwnerId, partnerKey, summary.unreadDoneKeys);
  }, [owner, bot.id, bot.deviceId, bot.sessionId, partnerKey, summary]);
  return null;
}
