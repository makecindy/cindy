import type { InteractionDecision } from '@cindy/maker-core';
import type { MigratedDecisionResolver } from '../../maker-ipc/sessionExecutionActions';
import { registerPendingExternal } from './pendingInteractions';

export function resolveMigratedFailure(kind: InteractionDecision['kind'], reason: string, resolve: MigratedDecisionResolver) {
  if (kind === 'plan_review') resolve({ kind, behavior: 'deny', reason }, 'system');
  else resolve(kind === 'ask_user_question' ? { kind, answers: {} } : { kind, behavior: 'deny', reason });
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
