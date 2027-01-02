import { isTerminalAgentErrorEvent, type SendOrigin, type Session, type SessionSendOptions, type SessionSendResult, type TurnPermissionPolicy } from '@cindy/maker-core';
import { isProductTurnDoneEvent } from '@cindy/maker-shared/turn-continuation';
import { beginTemporaryImPermission } from '../im/shared/temporaryTurnPermission.js';
import { createLogger } from '../logger.js';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

const log = createLogger('telegram-question');

interface QuestionRoute {
  kind: 'telegram' | 'channel' | 'guest-im';
  activate(session: object, clientId?: string): void | (() => void);
  source?: SendOrigin;
  answerOrigin: SendOrigin;
  permissions?: { session: Session; policy: TurnPermissionPolicy }
    | { session: Session; memberAccess: { reserve(): () => void; assertCurrent(): void } };
  guest?: boolean;
  owner?: boolean;
  group?: boolean;
}
const routes = new WeakMap<SendOrigin, QuestionRoute>();
export const TELEGRAM_QUESTION_ORIGIN = Symbol('telegram-question-origin');

export function telegramQuestionOrigin(
  activate: (session: object) => void,
  permissions?: QuestionRoute['permissions'],
  options?: { guest?: boolean; group?: boolean },
): SendOrigin {
  const origin: SendOrigin = { kind: 'user', surface: 'im' };
  const route: QuestionRoute = {
    kind: 'telegram',
    activate,
    answerOrigin: { kind: 'user' },
    permissions,
    ...(options?.guest ? { guest: true } : {}),
    ...(options?.group ? { group: true } : {}),
  };
  routes.set(origin, route);
  routes.set(route.answerOrigin, route);
  return origin;
}

export function guestImQuestionOrigin(
  permissions?: QuestionRoute['permissions'],
): SendOrigin {
  const origin: SendOrigin = { kind: 'user', surface: 'im' };
  const route: QuestionRoute = {
    kind: 'guest-im',
    activate: () => {},
    answerOrigin: { kind: 'user' },
    permissions,
    guest: true,
  };
  routes.set(origin, route);
  routes.set(route.answerOrigin, route);
  return origin;
}

export function channelQuestionAnswerOrigin(source: SendOrigin, activate: QuestionRoute['activate'], owner = false): SendOrigin {
  const answerOrigin: SendOrigin = { kind: 'user' };
  routes.set(answerOrigin, { kind: 'channel', activate, answerOrigin, source, ...(owner ? { owner: true } : {}) });
  return answerOrigin;
}

const ownerDirectImOrigins = new WeakSet<SendOrigin>();
export function ownerDirectImOrigin<T extends SendOrigin>(origin: T): T { ownerDirectImOrigins.add(origin); return origin; }
export function isOwnerDirectImOrigin(origin: SendOrigin | null | undefined): boolean { return !!origin && ownerDirectImOrigins.has(origin); }

export function isOwnerChannelQuestionAnswer(origin: SendOrigin | null | undefined): boolean {
  const route = origin ? routes.get(origin) : undefined;
  return route?.kind === 'telegram' ? route.guest !== true && route.group !== true : route?.owner === true;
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
  const permissions = origin && routes.get(origin)?.permissions;
  if (!permissions) return send({});
  if (permissions.session !== session) throw new Error('Question runtime changed');
  return withImTurnPermissions(permissions, send);
}

export async function withImTurnPermissions<Result extends SessionSendResult>(
  permissions: NonNullable<QuestionRoute['permissions']>,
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
      ...('memberAccess' in permissions
        ? {
            beforeProviderStart: () => permissions.memberAccess.assertCurrent(),
            onDispatching: () => permissions.memberAccess.assertCurrent(),
          }
        : { turnPermissionPolicy: permissions.policy }),
      afterTurnReserved: async () => {
        const generation = permissions.session.getTurnGeneration();
        if ('memberAccess' in permissions) restore = permissions.memberAccess.reserve();
        else await beginTemporaryImPermission(permissions.session, cleanup => { restore = cleanup; },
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
