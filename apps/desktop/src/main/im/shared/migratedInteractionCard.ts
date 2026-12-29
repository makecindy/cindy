import type { InteractionDecision } from '@cindy/maker-core';
import type { MigratedDecisionResolver } from '../../maker-ipc/sessionExecutionActions';
import { registerPendingExternal } from './pendingInteractions';

export function failedInteractionDecision(kind: InteractionDecision['kind'], reason: string): InteractionDecision {
  if (kind === 'ask_user_question') return { kind, answers: {}, dismissed: true };
  if (kind === 'plan_review') return { kind, behavior: 'deny', reason, dismissed: true };
  return { kind, behavior: 'deny', reason };
}

export function resolveMigratedFailure(kind: InteractionDecision['kind'], reason: string, resolve: MigratedDecisionResolver) {
  const decision = failedInteractionDecision(kind, reason);
  if (kind === 'plan_review') resolve(decision, 'system');
  else resolve(decision);
}

export async function publishMigratedCard(requestId: string, kind: InteractionDecision['kind'], resolve: MigratedDecisionResolver,
  send: () => Promise<{ messageId: string }>, extras: Parameters<typeof registerPendingExternal>[5],
  logError: (message: string) => void, afterSend?: () => Promise<void>) {
  let messageId: string;
  try {
    ({ messageId } = await send());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logError(`publishMigrated sendInteractiveCard failed: ${message}`);
    resolveMigratedFailure(kind, `card send failed: ${message}`, resolve);
    return;
  }
  try {
    if (afterSend) await afterSend();
    registerPendingExternal(requestId, kind, messageId, resolve, error => resolveMigratedFailure(kind, error.message, resolve), extras);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logError(`publishMigrated registerPendingExternal failed: ${message}`);
    resolveMigratedFailure(kind, `register failed: ${message}`, resolve);
  }
}
