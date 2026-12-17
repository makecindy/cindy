import type { InteractionDecision, InteractionRequest } from '@cindy/maker-core';
import type { MigratedDecisionResolver, PlanDecisionSource } from '../../maker-ipc/sessionExecutionActions';
import type { SharedPermission } from '../../maker-ipc/sharedPermission';
import type { ImChannelAdapter } from './types';

export interface TextInteractionOptions {
  timeoutMs?: number;
  sharedPermission?: SharedPermission;
  recordPlanSource?(decision: InteractionDecision, source: PlanDecisionSource): void;
}

export async function resolveMigratedTextInteraction(handle: NonNullable<ImChannelAdapter['handleTextInteraction']>,
  userId: string, request: InteractionRequest, resolve: MigratedDecisionResolver) {
  if (request.kind !== 'plan_review') return resolve(await handle(userId, request));
  const sources = new WeakMap<InteractionDecision, PlanDecisionSource>();
  const decision = await handle(userId, request, { recordPlanSource: (settled, source) => sources.set(settled, source) });
  resolve(decision, sources.get(decision) ?? 'unverified');
}
