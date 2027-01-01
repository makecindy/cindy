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
export function activeScheduledCardDelivery(session: Session) {
  const origin = session.getCurrentTurnOrigin?.();
  if (origin?.kind !== 'scheduler' || !origin.runId) return;
  const delivery = runs.get(origin.runId);
  if (!delivery || delivery.sessionId !== session.id) return;
  return { runId: origin.runId, delivery };
}
export function submitScheduledCard(session: Session, input: CardInput, sameInstance: () => boolean) {
  const active = activeScheduledCardDelivery(session);
  if (!active) return;
  const { runId, delivery } = active;
  const check = () => {
    const current = session.getCurrentTurnOrigin();
    if (!sameInstance() || current?.kind !== 'scheduler' || current.runId !== runId ||
        runs.get(runId) !== delivery) throw new Error('CARD_ROUTE_CHANGED');
  };
  return delivery.card(input, check);
}
