import { createHash } from 'node:crypto';
import { createLogger } from './logger.js';
import { taskResultClientIdForInput } from '../shared/botCollaboration.js';

const log = createLogger('bot-completion-wake');

export type BotCompletionWakeDelivery = 'direct' | 'coordinator';

function ref(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

export function isBotCompletionWakeClientId(clientId: string): boolean {
  return taskResultClientIdForInput(clientId) !== null;
}

export function recordBotCompletionWakeDelivery(params: {
  sessionId: string;
  clientId: string;
  delivery: BotCompletionWakeDelivery;
}): void {
  log.info('bot completion wake ' + JSON.stringify({
    kind: 'delivery',
    session: ref(params.sessionId),
    client: ref(params.clientId),
    delivery: params.delivery,
  }));
}

export function recordBotCompletionWakeSnapshot(params: {
  sessionId: string;
  clientIds: readonly string[];
  snapshotSize: number;
}): void {
  log.info('bot completion wake ' + JSON.stringify({
    kind: 'snapshot',
    session: ref(params.sessionId),
    clients: params.clientIds.map(ref),
    snapshotSize: params.snapshotSize,
  }));
}
