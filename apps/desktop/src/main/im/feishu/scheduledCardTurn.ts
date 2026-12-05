import type { Schedule } from '@cindy/maker-scheduler';
import { readChannelToolScope } from '../shared/channelToolScope.js';
import type { Session } from '@cindy/maker-core';
import type { CardInput } from './taskCards.js';

type CardResult = { cardId: string; revision: number };
interface ActiveScheduledDelivery {
  sessionId: string;
  card(input: CardInput, checkTurn: () => void): Promise<CardResult>;
}
const runs = new Map<string, ActiveScheduledDelivery>();
export function ownScheduledFeishuRun(runId: string, delivery: ActiveScheduledDelivery) {
  runs.set(runId, delivery);
  return () => { if (runs.get(runId) === delivery) runs.delete(runId); };
}
export function ownsScheduledFeishuRun(runId: string | undefined, sessionId: string) {
  return !!runId && runs.get(runId)?.sessionId === sessionId;
}
export function submitScheduledCard(session: Session, input: CardInput, sameInstance: () => boolean) {
  const origin = session.getCurrentTurnOrigin?.();
  if (origin?.kind !== 'scheduler' || !origin.runId) return;
  const delivery = runs.get(origin.runId);
  if (!delivery || delivery.sessionId !== session.id) return;
  const check = () => {
    const current = session.getCurrentTurnOrigin();
    if (!sameInstance() || current?.kind !== 'scheduler' || current.runId !== origin.runId ||
        runs.get(origin.runId!) !== delivery) throw new Error('CARD_ROUTE_CHANGED');
  };
  return delivery.card(input, check);
}

export function captureFeishuPlanOwner(context: { sessionId?: string; sessionInstanceId?: string }, current = () => true) {
  const { sessionId, sessionInstanceId } = context;
  const scope = readChannelToolScope({ sessionId, sessionInstanceId });
  if (!current() || !sessionId || !scope?.requesterIsOwner ||
      !(scope.channel === 'feishu' || scope.channel === 'hook' && scope.hookSource === 'feishu')) return;
  const actor = { sessionId, conversation: scope.laneUserId,
    channel: scope.channel === 'feishu' ? 'personal' as const : 'official' as const,
    check: () => current() && readChannelToolScope({ sessionId, sessionInstanceId }) === scope };
  return async (plan: Schedule) => (await import('../../scheduler-host/feishuDelivery.js')).authorizeSavedSchedule(plan, actor);
}
