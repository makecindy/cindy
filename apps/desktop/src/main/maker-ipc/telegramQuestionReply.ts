import { isTerminalAgentErrorEvent, type SendOrigin, type Session, type SessionSendOptions, type SessionSendResult, type TurnPermissionPolicy } from '@cindy/maker-core';
import { isProductTurnDoneEvent } from '@cindy/maker-shared/turn-continuation';
import { beginTemporaryImPermission } from '../im/shared/temporaryTurnPermission.js';
import { createLogger } from '../logger.js';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

const log = createLogger('telegram-question');

type AnswerInput = { live(): boolean; stop(): Promise<void> };

export class GuestQuestionOwner {
  retired = false;
  private readonly inputs = new Set<AnswerInput>();

  track(input: AnswerInput) {
    for (const previous of this.inputs) if (!previous.live()) this.inputs.delete(previous);
    this.inputs.add(input);
  }

  stopLive() {
    const pending = [...this.inputs].filter(input => input.live());
    this.inputs.clear();
    if (!pending.length) return;
    return Promise.all(pending.map(input => input.stop().catch(() => log.warn('Failed to stop IM answer'))));
  }

  retire() {
    this.retired = true;
    return this.stopLive();
  }
}

interface QuestionRoute {
  owner?: GuestQuestionOwner;
  kind: 'telegram' | 'channel' | 'guest-im';
  activate(session: object, clientId?: string): void | (() => void);
  source?: SendOrigin;
  answerOrigin: SendOrigin;
  permissions?: { session: Session; policy: TurnPermissionPolicy };
  guest?: boolean;
}
const routes = new WeakMap<SendOrigin, QuestionRoute>();
export const TELEGRAM_QUESTION_ORIGIN = Symbol('telegram-question-origin');

export function telegramQuestionOrigin(
  activate: (session: object) => void,
  permissions?: QuestionRoute['permissions'],
  options?: { guest?: boolean },
): SendOrigin {
  const origin: SendOrigin = { kind: 'user', surface: 'im' };
  const route: QuestionRoute = {
    kind: 'telegram',
    activate,
    answerOrigin: { kind: 'user' },
    permissions,
    ...(options?.guest ? { guest: true } : {}),
  };
  routes.set(origin, route);
  routes.set(route.answerOrigin, route);
  return origin;
}

export function questionAnswerOwner(origin?: SendOrigin | null) {
  return origin ? routes.get(origin)?.owner : undefined;
}

export function guestImQuestionOrigin(
  permissions?: QuestionRoute['permissions'],
  owner?: GuestQuestionOwner,
): SendOrigin {
  const origin: SendOrigin = { kind: 'user', surface: 'im' };
  const route: QuestionRoute = {
    kind: 'guest-im',
    owner,
    activate: () => {},
    answerOrigin: { kind: 'user' },
    permissions,
    guest: true,
  };
  routes.set(origin, route);
  routes.set(route.answerOrigin, route);
  return origin;
}

export function channelQuestionAnswerOrigin(source: SendOrigin, activate: QuestionRoute['activate']): SendOrigin {
  const answerOrigin: SendOrigin = { kind: 'user' };
  routes.set(answerOrigin, { kind: 'channel', activate, answerOrigin, source });
  return answerOrigin;
}

export function questionSourceTurn(origin: SendOrigin): SendOrigin {
  return routes.get(origin)?.source ?? origin;
}

export function hasChannelQuestionRoute(origin?: SendOrigin | null): origin is SendOrigin {
  return !!origin && routes.has(origin);
}

export function hasTelegramQuestionRoute(origin?: SendOrigin | null): origin is SendOrigin {
  return hasChannelQuestionRoute(origin) && routes.get(origin)?.kind === 'telegram';
}

export function isGuestChannelQuestionOrigin(origin?: SendOrigin | null): boolean {
  return !!origin && routes.get(origin)?.guest === true;
}

export function activateTelegramQuestionReply(origin: SendOrigin | undefined, session: object, clientId?: string) {
  const route = origin && routes.get(origin);
  if (route) return route.source ? route.activate(session, clientId) : route.activate(session);
}

type QueuedAnswer = AgentInputQueuedMessage & {
  [TELEGRAM_QUESTION_ORIGIN]?: Pick<AgentInputQueuedMessage, 'clientId' | 'text' | 'persistedContent'> & { origin: SendOrigin };
};

export function stampTelegramQuestionAnswer(item: QueuedAnswer, origin: SendOrigin): void {
  item[TELEGRAM_QUESTION_ORIGIN] = { origin, clientId: item.clientId, text: item.text, persistedContent: item.persistedContent };
  if (isGuestChannelQuestionOrigin(origin)) {
    item.channelGuestInput = true;
  }
}

export function telegramQuestionAnswerOrigin(item: QueuedAnswer): SendOrigin | undefined {
  const receipt = item[TELEGRAM_QUESTION_ORIGIN];
  if (!receipt || receipt.clientId !== item.clientId || receipt.text !== item.text ||
      receipt.persistedContent !== item.persistedContent || item.files?.length || item.sessionRefs?.length ||
      item.mentions?.length || item.agentReferences?.length || item.contextFiles?.length || item.mergedDeliveryClientIds?.length) return;
  return routes.get(receipt.origin)?.answerOrigin;
}

export function inheritTelegramQuestionRetry(previous: QueuedAnswer, retry: QueuedAnswer): void {
  if (previous.channelGuestInput) retry.channelGuestInput = true;
  const origin = telegramQuestionAnswerOrigin(previous);
  if (origin) stampTelegramQuestionAnswer(retry, origin);
}

export async function withTelegramQuestionPolicy(
  origin: SendOrigin | undefined,
  session: object,
  send: (options: Partial<SessionSendOptions>) => Promise<SessionSendResult>,
): Promise<SessionSendResult> {
  if (questionAnswerOwner(origin)?.retired) throw new Error('Question runtime changed');
  const permissions = origin && routes.get(origin)?.permissions;
  if (!permissions) return send({});
  if (permissions.session !== session) throw new Error('Question runtime changed');
  return withImTurnPermissions(permissions, send);
}

export async function withImTurnPermissions<Result extends SessionSendResult>(
  permissions: { session: Session; policy: TurnPermissionPolicy },
  send: (options: Partial<SessionSendOptions>) => Promise<Result>,
): Promise<Result> {
  let restore = () => {};
  let unsubscribe = () => {};
  let unsubscribeStatus = () => {};
  const cleanup = () => {
    unsubscribe();
    unsubscribeStatus();
    restore();
    restore = () => {};
  };
  try {
    const result = await send({
      turnPermissionPolicy: permissions.policy,
      afterTurnReserved: async () => {
        const generation = permissions.session.getTurnGeneration();
        await beginTemporaryImPermission(permissions.session, cleanup => { restore = cleanup; },
          () => log.warn('temporary question permission cleanup failed'));
        unsubscribe = permissions.session.onEvent(event => {
          const terminal = permissions.session.getObservedCurrentTurnTerminal();
          if (permissions.session.getTurnGeneration() === generation &&
              event.sessionInstanceId === permissions.session.instanceId &&
              event.sessionTurnGeneration === generation && terminal.generation === generation &&
              terminal.kind !== 'none' && event.turnScope !== 'background' && !event.agentMeta?.parentUuid &&
              (isProductTurnDoneEvent(event) || isTerminalAgentErrorEvent(event))) cleanup();
        });
        unsubscribeStatus = permissions.session.onStatusChange(status => {
          if (status === 'closed' || status === 'error') cleanup();
        });
      },
    });
    if (!result.accepted) cleanup();
    return result;
  } catch (error) { cleanup(); throw error; }
}
