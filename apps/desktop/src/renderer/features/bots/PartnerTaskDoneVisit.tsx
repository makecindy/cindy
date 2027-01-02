import { useEffect, useMemo, useRef, useSyncExternalStore, type RefObject } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { BotChatIdentity } from './BotSessionContentHeader';
import { useBotGroupList } from './botGroupStore';
import { taskCreatorFilterKey } from './cindyDeviceRoster';
import { useCompanionCloud } from './companionCloudStore';
import { acknowledgePartnerTaskDone, usePartnerTaskDoneVisitState, type PartnerTaskDoneVisitState as Visit } from './partnerTaskDoneAckStore';
import { useCompanionNestedTasks } from './useCompanionNestedTasks';
import { useRemoteCindyIds } from './useRemoteBots';
import { PARTNER_TASK_DONE_VISIT_PARAM as VISIT_PARAM } from './companionChatTarget';

export function partnerTaskDoneVisitRoute(route: string, ownerId: string | null): string {
  const query = new URLSearchParams();
  query.set(VISIT_PARAM, JSON.stringify(ownerId));
  return `${route}${route.includes('?') ? '&' : '?'}${query}`;
}

export function PartnerTaskDoneVisit({ bot }: { bot: BotChatIdentity }) {
  const initial = useRef<Visit | null>(null);
  const scoped = usePartnerTaskDoneVisitState();
  return bot.canonicalChat === true ? <PartnerTaskDoneVisitSnapshot bot={bot} initial={scoped ?? initial} /> : null;
}

function PartnerTaskDoneVisitSnapshot({ bot, initial }: { bot: BotChatIdentity; initial: RefObject<Visit | null> }) {
  const location = useLocation();
  const navigate = useNavigate();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
  const cloud = useCompanionCloud();
  const cindyIds = useRemoteCindyIds();
  const { groups } = useBotGroupList();
  const partners = useMemo(() => [{ rowKey: 'visit', bot: {
    id: bot.id, templateId: bot.templateId, deviceId: bot.deviceId, sessionId: bot.sessionId,
  } }], [bot.id, bot.templateId, bot.deviceId, bot.sessionId]);
  const { nestedTasksByPartner } = useCompanionNestedTasks(partners, groups);
  const partnerKey = taskCreatorFilterKey(cindyIds.has(bot.id) ? { ...bot, templateId: 'cindy' } : bot, cloud);
  const summary = nestedTasksByPartner.get('visit');
  useEffect(() => {
    const visit = JSON.stringify([owner.dataOwnerId, owner.generation, bot.id, bot.deviceId]);
    const search = new URLSearchParams(location.search);
    const acknowledged = search.get(VISIT_PARAM);
    const sessionChanged = bot.sessionId && initial.current?.sessionId && bot.sessionId !== initial.current.sessionId;
    if (initial.current?.visit !== visit || sessionChanged) initial.current = {
      visit, sessionId: bot.sessionId ?? null, consumed: acknowledged === JSON.stringify(owner.dataOwnerId),
    };
    else if (bot.sessionId) initial.current.sessionId = bot.sessionId;
    if (acknowledged !== null) {
      search.delete(VISIT_PARAM);
      const query = search.toString();
      navigate(`${location.pathname}${query ? `?${query}` : ''}${location.hash}`, {
        replace: true,
        ...(location.state != null ? { state: location.state } : {}),
      });
    }
    if (initial.current.consumed || !summary || summary.initialSnapshotReady !== true) return;
    initial.current.consumed = true;
    acknowledgePartnerTaskDone(owner.dataOwnerId, partnerKey, summary.unreadDoneKeys);
  }, [owner, bot.id, bot.deviceId, bot.sessionId, partnerKey, summary, initial, location.pathname, location.search, location.hash, location.state, navigate]);
  return null;
}
